// Ostatni krok workflow „Update offer”: zamienia wynik przebiegu w jedno issue z podsumowaniem.
// GitHub wysyła je mailem właścicielowi repozytorium (wzmianka @właściciel). Workflow kończy się
// sukcesem także przy problemach z ofertą, żeby jedynym mailem było to podsumowanie.
//
// Wejście (zmienne środowiskowe): wyniki kroków OFFER, STATUS, VERIFY, PUBLISH, DEPLOY, PRODUCTION,
// PROD_TESTS, a także LABEL, MONTH, SHA, PRODUCTION_URL, SITE_URL, OFFER_SUMMARY, RUN_URL,
// EVENT_NAME, GITHUB_REPOSITORY, GITHUB_REPOSITORY_OWNER, GITHUB_SERVER_URL, GH_TOKEN.
// --dry-run wypisuje issue zamiast je zakładać.

import { readFile } from "node:fs/promises"

const env = process.env
const ok = (name) => env[name] === "success"
const summary = (await readFile(env.OFFER_SUMMARY, "utf8").catch(() => "")).trim()
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Warsaw", day: "numeric" }).format(new Date())
const mention = `@${env.GITHUB_REPOSITORY_OWNER}`
const commitUrl = env.SHA ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/commit/${env.SHA}` : ""
const links = [commitUrl && `commit: ${commitUrl}`, `przebieg: ${env.RUN_URL}`].filter(Boolean).join(" · ")

const checks = (items) => items.map(([done, text]) => `- ${done ? "✅" : "❌"} ${text}`).join("\n")
const before = [
  [ok("VERIFY"), "przed wdrożeniem: testy kalkulatora, typecheck, lint, build, testy przeglądarkowe (komputer i telefon) oraz zgodność serii i stawek z obligacjeskarbowe.pl"],
]
const after = [
  [ok("DEPLOY"), "Cloudflare Pages zbudował i wdrożył zmianę"],
  [ok("PRODUCTION"), `produkcja pokazuje nowe serie (${env.PRODUCTION_URL || env.SITE_URL})`],
  [ok("PROD_TESTS"), "testy przeglądarkowe przeszły na produkcji"],
]

function report() {
  if (!ok("OFFER")) {
    return {
      title: "Aktualizacja oferty nie powiodła się",
      body: `${mention} nie udało się odczytać oferty z obligacjeskarbowe.pl, więc **produkcja jest bez zmian**.\n\n${summary}\n\nNajczęstsza przyczyna to zmiana wyglądu strony źródłowej, wtedy parser (\`scripts/update-offer.mjs\`) wymaga poprawki. Kolejna zaplanowana próba odbędzie się jutro, jeśli jest 1. lub 2. dzień miesiąca.\n\n${links}`,
    }
  }
  if (env.STATUS === "pending") {
    // Strona publikuje ofertę zwykle 1. dnia miesiąca. Do 3. dnia czekamy bez powiadomień.
    if (env.EVENT_NAME !== "schedule" || Number(today) < 3) return null
    return {
      title: `Oferta na ${env.MONTH || "ten miesiąc"} nie pojawiła się na obligacjeskarbowe.pl`,
      body: `${mention} ${summary}\n\nAplikacja pokazuje poprzednią ofertę z ostrzeżeniem, że jest archiwalna. Gdy oferta się pojawi, uruchom workflow ręcznie (Actions → Update offer → Run workflow).\n\n${links}`,
    }
  }
  if (env.STATUS !== "updated") return null
  if (!ok("VERIFY")) {
    return {
      title: `Oferta ${env.LABEL}: nowe dane nie przeszły testów, produkcja bez zmian`,
      body: `${mention} pobrałem nową ofertę, ale aplikacja z nowymi danymi nie przeszła weryfikacji, więc **nic nie trafiło na produkcję**. Szczegóły błędu są w przebiegu workflow.\n\n${summary}\n\n${links}`,
    }
  }
  if (!ok("PUBLISH")) {
    return {
      title: `Oferta ${env.LABEL}: nie udało się wypchnąć zmiany na main`,
      body: `${mention} nowa oferta przeszła testy, ale push na \`main\` się nie powiódł, więc **produkcja jest bez zmian**.\n\n${summary}\n\n${links}`,
    }
  }
  const allGood = after.every(([done]) => done)
  return {
    title: allGood
      ? `Oferta ${env.LABEL} jest na produkcji`
      : `Oferta ${env.LABEL} wypchnięta, ale weryfikacja produkcji nie przeszła`,
    body: [
      allGood
        ? `${mention} oferta **${env.LABEL}** jest już na produkcji: ${env.SITE_URL}`
        : `${mention} oferta **${env.LABEL}** jest na \`main\`, ale nie wszystko po wdrożeniu się potwierdziło. Sprawdź ${env.SITE_URL}.`,
      "",
      summary,
      "",
      "#### Co sprawdziłem",
      "",
      checks([...before, ...after]),
      "",
      links,
    ].join("\n"),
  }
}

const issue = report()
if (!issue) {
  console.log("Brak powiadomienia dla tego przebiegu.")
} else if (process.argv.includes("--dry-run")) {
  console.log(`# ${issue.title}\n\n${issue.body}`)
} else {
  const response = await fetch(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/issues`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github+json", "content-type": "application/json" },
    body: JSON.stringify(issue),
  })
  if (!response.ok) throw new Error(`Nie udało się założyć issue: HTTP ${response.status} ${await response.text()}`)
  console.log(`Podsumowanie: ${(await response.json()).html_url}`)
}
