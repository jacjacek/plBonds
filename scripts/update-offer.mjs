// Pobiera bieżącą ofertę z obligacjeskarbowe.pl i aktualizuje data/bonds.json oraz tabelę w README.md.
//
// Wynik (w $GITHUB_OUTPUT, jeśli jest ustawiony, i na stdout):
//   status=unchanged  dane są aktualne, nic nie zmieniono
//   status=pending    na stronie nie ma jeszcze oferty na bieżący miesiąc
//   status=updated    nowa oferta zapisana; nietypowe zmiany (marża, opłata, cena, duży skok stawki…)
//                     są wypisane w podsumowaniu jako uwagi (notes=<liczba>)
// Podsumowanie w Markdown trafia do pliku $OFFER_SUMMARY (domyślnie offer-summary.md).
// Błąd parsowania kończy skrypt kodem 1 i nie zmienia plików.
//
// Opcje: --dry-run (nie zapisuje plików), --source-dir <dir> (czyta zapisane strony zamiast pobierać).

import { appendFile, readFile, writeFile } from "node:fs/promises"
import path from "node:path"

const ROOT = new URL("../", import.meta.url)
const DATA_FILE = new URL("data/bonds.json", ROOT)
const README_FILE = new URL("README.md", ROOT)
const SOURCE = "https://www.obligacjeskarbowe.pl"
const args = process.argv.slice(2)
const dryRun = args.includes("--dry-run")
const sourceDir = args.includes("--source-dir") ? args[args.indexOf("--source-dir") + 1] : null
const summaryFile = process.env.OFFER_SUMMARY ?? "offer-summary.md"

const MONTHS = ["styczeń", "luty", "marzec", "kwiecień", "maj", "czerwiec", "lipiec", "sierpień", "wrzesień", "październik", "listopad", "grudzień"]
const MONTHS_GENITIVE = ["stycznia", "lutego", "marca", "kwietnia", "maja", "czerwca", "lipca", "sierpnia", "września", "października", "listopada", "grudnia"]
// Zmiana stawki początkowej (p.p.), powyżej której podsumowanie zwraca na nią uwagę.
const MAX_AUTO_RATE_CHANGE = 1

class ParseError extends Error {}
const fail = (message) => { throw new ParseError(message) }

const num = (text) => Number(text.replace(",", "."))
const pl = (value) => value.toLocaleString("pl-PL", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const isoFromPl = (date) => date.split(".").reverse().join("-")
const plDate = (iso) => iso.split("-").reverse().join(".")
const warsawToday = () => {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Warsaw", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date())
  const get = (type) => parts.find((part) => part.type === type).value
  return `${get("year")}-${get("month")}-${get("day")}`
}
const daysBetween = (from, to) => (new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86_400_000

async function getPage(urlPath) {
  if (sourceDir) {
    const name = urlPath === "/" ? "home.html" : `${path.basename(urlPath.replace(/\/$/, ""))}.html`
    return readFile(path.join(sourceDir, name), "utf8")
  }
  let lastError
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(new URL(urlPath, SOURCE), {
        signal: AbortSignal.timeout(30_000),
        headers: { "user-agent": "plBonds offer updater (+https://github.com/jacjacek/plBonds)" },
      })
      if (!response.ok) throw new Error(`HTTP ${response.status} dla ${urlPath}`)
      return await response.text()
    } catch (error) {
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, attempt * 5_000))
    }
  }
  fail(`Nie udało się pobrać ${SOURCE}${urlPath}: ${lastError.message}`)
}

const toText = (html) => html
  .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
  .replace(/<[^>]+>/g, " ")
  .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#8211;|&ndash;/g, "–")
  .replace(/\s+/g, " ")

function parseCards(html) {
  const cards = [...html.matchAll(/<a\b(?=[^>]*class="product-card__link")[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)]
    .map(([, href, body]) => ({ href, body, series: href.match(/\/([a-z]{3}\d{4})\/$/i)?.[1]?.toUpperCase() }))
    .filter((card) => card.series)
  return cards.map((card) => {
    const text = toText(card.body)
    const rate = text.match(/(\d+,\d+)\s*%/)?.[1]
    if (!rate) fail(`Brak oprocentowania na karcie ${card.series}.`)
    return {
      name: card.series.slice(0, 3),
      series: card.series,
      path: card.href,
      rate: num(rate),
      title: toText(card.body.match(/product-card__title[^>]*>([\s\S]*?)<\/h3>/)?.[1] ?? "").trim(),
      label: toText(card.body.match(/product-card__label[^>]*>([\s\S]*?)<\/span>\s*<\/span>/)?.[1] ?? "").trim(),
    }
  })
}

function parseDetails(html, bond) {
  const text = toText(html)
  const block = text.match(/Seria: [\s\S]{0,900}/)?.[0] ?? fail(`Brak sekcji „Seria:” na stronie ${bond.name}.`)
  const field = (regex, label) => block.match(regex) ?? fail(`Brak pola „${label}” dla ${bond.name}.`)
  const series = field(/^Seria:\s*([A-Z]{3}\d{4})/, "Seria")[1]
  const rate = num(field(/Oprocentowanie:\s*(\d+,\d+)\s*%/, "Oprocentowanie")[1])
  const [, periodFrom, periodTo] = field(/Okres oprocentowania:\s*(\d\d\.\d\d\.\d{4})\s*-\s*(\d\d\.\d\d\.\d{4})/, "Okres oprocentowania")
  const [, saleFrom, saleTo] = field(/Sprzedaż:\s*(\d\d\.\d\d\.\d{4})\s*-\s*(\d\d\.\d\d\.\d{4})/, "Sprzedaż")
  const purchasePrice = num(field(/Cena sprzedaży jednej obligacji:\s*(\d+,\d+)\s*zł/, "Cena sprzedaży")[1])
  const exchange = block.match(/Cena zamiany jednej obligacji:\s*(\d+,\d+)\s*zł/)
  let margin = 0
  if (bond.basedOnNBP) margin = num(field(/NBP\s*\+\s*(\d+,\d+)\s*%/, "marża NBP")[1])
  else if (bond.basedOnInflation) margin = num(field(/marża\s*(\d+,\d+)\s*%\s*\+\s*inflacja/, "marża")[1])
  let penalty = 0
  if (!bond.loseInterestOnEarlyWithdrawal) {
    // Strona wymienia opłaty dla starszych emisji przed bieżącą; obowiązuje ostatnia.
    const fees = [...text.matchAll(/[Oo]płata wynosi\s*(\d+,\d+)\s*zł od każdej obligacji/g)].map((match) => num(match[1]))
    if (!fees.length) fail(`Brak opłaty za wcześniejszy wykup dla ${bond.name}.`)
    penalty = fees.at(-1)
  }
  const maturityInterest = bond.loseInterestOnEarlyWithdrawal
    ? num(field(/Odsetki:\s*(\d+,\d+)\s*zł/, "Odsetki")[1]) : undefined
  const letter = html.match(/<a\b[^>]*href="([^"]+\.pdf)"[^>]*>\s*Zobacz list emisyjny/i)?.[1]
    ?? fail(`Brak linku do listu emisyjnego dla ${bond.name}.`)
  return {
    series, rate, margin, penalty, purchasePrice, maturityInterest,
    exchangePrice: exchange ? num(exchange[1]) : null,
    periodFrom: isoFromPl(periodFrom), periodTo: isoFromPl(periodTo),
    saleFrom: isoFromPl(saleFrom), saleTo: isoFromPl(saleTo),
    emissionLetterUrl: new URL(letter, SOURCE).href,
  }
}

function readmeOffer(offer, bonds) {
  const [year, month] = offer.month.split("-").map(Number)
  const verified = new Date(`${offer.verifiedAt}T00:00:00Z`)
  const order = ["OTS", "ROR", "DOR", "TOS", "COI", "ROS", "EDO", "ROD"]
  const years = (months) => ({ 3: "3 miesiące", 36: "3 lata" })[months] ?? `${months} mies.`
  const rows = order.map((name) => bonds.find((bond) => bond.name === name)).map((bond) => {
    const start = bond.variableRate ? `${pl(bond.interestRate)}% w 1. ${bond.basedOnNBP ? "miesiącu" : "roku"}` : `${pl(bond.interestRate)}%`
    const later = bond.variableRate ? `${bond.basedOnNBP ? "NBP" : "inflacja"} + ${pl(bond.margin)} p.p.` : `stała przez ${years(bond.maturityMonths)}`
    const fee = bond.loseInterestOnEarlyWithdrawal ? "brak, utrata odsetek" : `${pl(bond.penalty)} zł`
    return `| ${bond.name} | ${bond.series} | ${start} | ${later} | ${fee} |`
  })
  return [
    `Dane zweryfikowano **${verified.getUTCDate()} ${MONTHS_GENITIVE[verified.getUTCMonth()]} ${verified.getUTCFullYear()} r.**, dla sprzedaży **${Number(offer.validFrom.slice(8))}–${Number(offer.validTo.slice(8))} ${MONTHS_GENITIVE[month - 1]} ${year} r.**, w [oficjalnym serwisie](https://www.obligacjeskarbowe.pl/). Dane i linki do listów emisyjnych są w \`data/bonds.json\`. Co miesiąc aktualizuje je workflow \`.github/workflows/offer.yml\`.`,
    "",
    "| Typ | Seria | Stawka początkowa rocznie | Kolejne okresy | Opłata za wcześniejszy wykup/szt. |",
    "| --- | --- | ---: | --- | ---: |",
    ...rows,
  ].join("\n")
}

function replaceReadmeOffer(readme, section) {
  const start = readme.indexOf("## Oferta\n")
  const end = readme.indexOf("\n## Zasady symulacji")
  if (start < 0 || end < start) fail("README.md nie ma sekcji „## Oferta” przed „## Zasady symulacji”.")
  return `${readme.slice(0, start)}## Oferta\n\n${section}\n${readme.slice(end)}`
}

async function main() {
  const data = JSON.parse(await readFile(DATA_FILE, "utf8"))
  const today = warsawToday()
  const currentMonth = today.slice(0, 7)

  const cards = parseCards(await getPage("/"))
  const names = data.bonds.map((bond) => bond.name)
  if (cards.length !== names.length || !names.every((name) => cards.some((card) => card.name === name))) {
    fail(`Zmieniona struktura oferty: na stronie są ${cards.map((card) => card.series).join(", ") || "brak kart"}, oczekiwano ${names.join(", ")}.`)
  }

  const review = []
  const changes = []
  const bonds = []
  let saleFrom, saleTo
  for (const bond of data.bonds) {
    const card = cards.find((item) => item.name === bond.name)
    const details = parseDetails(await getPage(card.path), bond)
    if (details.series !== card.series) fail(`Seria na karcie (${card.series}) różni się od strony szczegółów (${details.series}).`)
    if (details.rate !== card.rate) fail(`${card.series}: oprocentowanie na karcie ${card.rate}% ≠ na stronie szczegółów ${details.rate}%.`)
    if (!(details.rate > 0 && details.rate < 20)) fail(`${card.series}: nieprawdopodobne oprocentowanie ${details.rate}%.`)
    if (details.periodFrom !== details.saleFrom) fail(`${card.series}: okres oprocentowania (${details.periodFrom}) nie zaczyna się w dniu sprzedaży (${details.saleFrom}).`)
    saleFrom ??= details.saleFrom
    saleTo ??= details.saleTo
    if (details.saleFrom !== saleFrom || details.saleTo !== saleTo) fail(`${card.series}: inny okres sprzedaży niż pozostałe serie.`)

    const next = {
      ...bond,
      series: details.series,
      interestRate: details.rate,
      margin: details.margin,
      penalty: details.penalty,
      purchasePrice: details.purchasePrice,
      exchangePrice: details.exchangePrice,
      interestPeriod: `${details.periodFrom.split("-").reverse().join(".")} – ${details.periodTo.split("-").reverse().join(".")}`,
      detailsUrl: new URL(card.path, SOURCE).href,
      emissionLetterUrl: details.emissionLetterUrl,
    }
    if (bond.variableRate) next.interestDetails = bond.interestDetails.replace(/\d+,\d+ p\.p\./, `${pl(details.margin)} p.p.`)
    if (!bond.loseInterestOnEarlyWithdrawal) next.withdrawalFee = `${pl(details.penalty)} zł`
    if (details.maturityInterest !== undefined) {
      next.maturityInterest = details.maturityInterest
      next.interestDetails = bond.interestDetails.replace(/\d+,\d+ zł/, `${pl(details.maturityInterest)} zł`)
      const expected = 100 * details.rate / 100 * daysBetween(details.periodFrom, details.periodTo) / 365
      if (Math.abs(expected - details.maturityInterest) > 0.011) {
        review.push(`${details.series}: odsetki ${pl(details.maturityInterest)} zł nie zgadzają się z wyliczeniem ${pl(expected)} zł.`)
      }
    }

    const label = `${bond.series} → ${next.series}`
    if (card.title !== bond.displayName) review.push(`${next.series}: zmieniona nazwa na stronie („${card.title}”, w aplikacji „${bond.displayName}”).`)
    if (card.label !== bond.typeLabel) review.push(`${next.series}: zmieniony typ oprocentowania („${card.label}”, w aplikacji „${bond.typeLabel}”).`)
    if (next.margin !== bond.margin) review.push(`${next.series}: zmiana marży ${pl(bond.margin)} → ${pl(next.margin)} p.p.`)
    if (next.penalty !== bond.penalty) review.push(`${next.series}: zmiana opłaty za wcześniejszy wykup ${pl(bond.penalty)} → ${pl(next.penalty)} zł.`)
    if (next.purchasePrice !== bond.purchasePrice) review.push(`${next.series}: zmiana ceny sprzedaży ${pl(bond.purchasePrice)} → ${pl(next.purchasePrice)} zł.`)
    if (next.exchangePrice !== bond.exchangePrice) review.push(`${next.series}: zmiana ceny zamiany ${bond.exchangePrice ?? "brak"} → ${next.exchangePrice ?? "brak"}.`)
    if (Math.abs(next.interestRate - bond.interestRate) > MAX_AUTO_RATE_CHANGE) {
      review.push(`${next.series}: duża zmiana oprocentowania ${pl(bond.interestRate)}% → ${pl(next.interestRate)}%.`)
    }
    const changed = Object.keys(next).filter((key) => JSON.stringify(next[key]) !== JSON.stringify(bond[key]))
    if (changed.length) changes.push({ name: bond.name, label, old: bond, next, changed })
    bonds.push(next)
  }

  const sourceMonth = saleFrom.slice(0, 7)
  const result = (status, extra = {}) => ({ status, month: sourceMonth, ...extra })
  let outcome
  if (sourceMonth !== currentMonth) {
    outcome = result("pending", { message: `Na stronie jest oferta ${sourceMonth} (sprzedaż ${saleFrom} – ${saleTo}), a bieżący miesiąc to ${currentMonth}.` })
  } else if (data.offer.month === sourceMonth && !changes.length) {
    outcome = result("unchanged", { message: `Oferta ${sourceMonth} w aplikacji jest zgodna ze stroną źródłową.` })
  } else {
    const [year, month] = sourceMonth.split("-").map(Number)
    const offer = {
      ...data.offer,
      month: sourceMonth,
      label: `${MONTHS[month - 1]} ${year}`,
      validFrom: saleFrom,
      validTo: saleTo,
      verifiedAt: today,
    }
    const nextData = { ...data, offer, bonds }
    const readme = replaceReadmeOffer(await readFile(README_FILE, "utf8"), readmeOffer(offer, bonds))
    if (!dryRun) {
      await writeFile(DATA_FILE, `${JSON.stringify(nextData, null, 2)}\n`)
      await writeFile(README_FILE, readme)
    }
    outcome = result("updated", { label: offer.label, offer, review, changes })
  }

  const summary = renderSummary(outcome, data.offer)
  await writeFile(summaryFile, summary)
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, `status=${outcome.status}\nmonth=${outcome.month}\nlabel=${outcome.label ?? ""}\nnotes=${outcome.review?.length ?? 0}\n`)
  }
  console.log(summary)
  console.log(`status=${outcome.status}`)
}

function renderSummary(outcome, oldOffer) {
  if (outcome.status === "pending" || outcome.status === "unchanged") return `${outcome.message}\n`
  const lines = [`### Oferta: ${oldOffer.label} → ${outcome.label}`, ""]
  const newMonth = oldOffer.month !== outcome.offer.month
  const rateChanges = outcome.changes.filter(({ old, next }) => old.interestRate !== next.interestRate)
  lines.push(`**Powód:** ${newMonth
    ? `Ministerstwo Finansów rozpoczęło sprzedaż obligacji na ${outcome.label} (${plDate(outcome.offer.validFrom)} – ${plDate(outcome.offer.validTo)}). Każdy typ ma nową serię, a serie z poprzedniego miesiąca nie są już sprzedawane.`
    : `oferta na ${outcome.label} zmieniła się w trakcie miesiąca.`}${rateChanges.length
    ? ` Zmieniło się oprocentowanie pierwszego okresu: ${rateChanges.map(({ next, old }) => `${next.name} ${pl(old.interestRate)}% → ${pl(next.interestRate)}%`).join(", ")}.`
    : " Oprocentowanie, marże i opłaty są takie same jak w poprzedniej ofercie."}`, "")
  lines.push(`Dane pobrane ${plDate(outcome.offer.verifiedAt)} z ${SOURCE}/ (strona główna i strony wszystkich serii).`, "")
  lines.push("| Typ | Seria | Oprocentowanie | Marża | Opłata za wcześniejszy wykup |", "| --- | --- | ---: | ---: | ---: |")
  const arrow = (a, b, unit = "") => (a === b ? `${pl(b)}${unit}` : `${pl(a)}${unit} → **${pl(b)}${unit}**`)
  for (const { name, old, next } of outcome.changes) {
    const series = old.series === next.series ? next.series : `${old.series} → **${next.series}**`
    lines.push(`| ${name} | ${series} | ${arrow(old.interestRate, next.interestRate, "%")} | ${arrow(old.margin, next.margin, " p.p.")} | ${arrow(old.penalty, next.penalty, " zł")} |`)
  }
  const ots = outcome.changes.find(({ next, changed }) => changed.includes("maturityInterest") && next.maturityInterest !== undefined)
  if (ots) {
    const days = daysBetween(...ots.next.interestPeriod.split(" – ").map(isoFromPl))
    lines.push("", `OTS: odsetki za cały okres ${ots.old.maturityInterest !== undefined ? `${pl(ots.old.maturityInterest)} → ` : ""}**${pl(ots.next.maturityInterest)} zł** na obligację (okres ${ots.next.interestPeriod}, ${days} dni). Kalkulator liczy je z tej oficjalnej kwoty.`)
  }
  lines.push("", "Kody serii, okresy oprocentowania i linki do listów emisyjnych zaktualizowano dla wszystkich typów.")
  if (outcome.review.length) {
    lines.push("", "#### Zmiany warunków — warto zerknąć", "", ...outcome.review.map((item) => `- ${item}`))
  }
  return `${lines.join("\n")}\n`
}

main().catch(async (error) => {
  const message = error instanceof ParseError ? error.message : `${error.stack ?? error}`
  console.error(`::error::${message}`)
  await writeFile(summaryFile, `Aktualizacja oferty nie powiodła się: ${message}\n`).catch(() => {})
  process.exit(1)
})
