// Czeka, aż produkcja serwuje ofertę z data/bonds.json, i wypisuje adres, na którym ją potwierdzono.
//
// Użycie: node scripts/verify-production.mjs <adres-produkcyjny-pages.dev> [domena-własna]
// Adres pages.dev (produkcyjne wdrożenie Cloudflare Pages) musi pokazać wszystkie serie.
// Domena własna też musi je pokazać, chyba że odrzuca zapytania z tej maszyny (np. ochrona przed botami
// odrzuca serwery GitHuba). Wtedy kończy się ostrzeżeniem, a nie błędem.
// Wynik: url=<adres do testów przeglądarkowych> w $GITHUB_OUTPUT.

import { appendFile, readFile } from "node:fs/promises"

const [pagesUrl, customUrl] = process.argv.slice(2)
if (!pagesUrl) throw new Error("Podaj adres produkcyjny Cloudflare Pages.")
const { offer, bonds } = JSON.parse(await readFile(new URL("../data/bonds.json", import.meta.url), "utf8"))
const expected = [...bonds.map((bond) => bond.series), offer.label]
const attempts = Number(process.env.VERIFY_ATTEMPTS ?? 30)
const delay = Number(process.env.VERIFY_DELAY_MS ?? 20_000)

async function check(url) {
  try {
    const target = new URL(url)
    target.searchParams.set("v", Date.now().toString(36))
    const response = await fetch(target, {
      signal: AbortSignal.timeout(30_000),
      headers: { "user-agent": "Mozilla/5.0 (compatible; plBonds-offer-check; +https://github.com/jacjacek/plBonds)", "cache-control": "no-cache" },
    })
    const html = await response.text()
    const missing = response.ok ? expected.filter((value) => !html.includes(value)) : expected
    return { status: response.status, missing, snippet: html.slice(0, 200).replace(/\s+/g, " ") }
  } catch (error) {
    return { status: `błąd sieci (${error.cause?.code ?? error.message})`, missing: expected, snippet: "" }
  }
}

const label = (status) => (typeof status === "number" ? `HTTP ${status}` : status)
const done = new Map()
let blocked = 0
for (let attempt = 1; attempt <= attempts; attempt++) {
  for (const url of [pagesUrl, customUrl].filter(Boolean)) {
    if (done.has(url)) continue
    const result = await check(url)
    if (!result.missing.length) {
      done.set(url, result)
      console.log(`${url}: ${label(result.status)}, wszystkie serie i „${offer.label}” są na stronie.`)
    } else {
      console.log(`${url}: ${label(result.status)}, brakuje: ${result.missing.join(", ")}${typeof result.status === "number" && result.status >= 400 ? ` — ${result.snippet}` : ""}`)
      done.set(`${url}#last`, result)
      if (url === customUrl && !(typeof result.status === "number" && result.status < 400)) blocked++
    }
  }
  // Domena odrzucająca zapytania trzy razy z rzędu nie zmieni zdania; nie czekamy na nią dłużej.
  if (done.has(pagesUrl) && (!customUrl || done.has(customUrl) || blocked >= 3)) break
  if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, delay))
}

if (!done.has(pagesUrl)) {
  console.error(`::error::Produkcyjne wdrożenie ${pagesUrl} nie pokazuje nowej oferty.`)
  process.exit(1)
}
let testUrl = pagesUrl
if (customUrl) {
  const last = done.get(`${customUrl}#last`)
  if (done.has(customUrl)) testUrl = customUrl
  else if (typeof last?.status === "number" && last.status < 400) {
    console.error(`::error::${customUrl} odpowiada, ale nadal serwuje starą ofertę (brakuje: ${last.missing.join(", ")}).`)
    process.exit(1)
  } else {
    console.log(`::warning::${customUrl} odrzuca zapytania z tej maszyny (${label(last?.status)}). Oferta potwierdzona na ${pagesUrl}, który serwuje to samo wdrożenie.`)
  }
}
if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `url=${testUrl}\n`)
