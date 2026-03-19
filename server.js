const express = require("express");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const Anthropic = require("@anthropic-ai/sdk");

const app = express();
const upload = multer({ storage: multer.memoryStorage() });

// Load controlling schema once at startup
const schemaPath = path.join(__dirname, "schemat_kontrolingowy.json");
const controllingSchema = JSON.parse(fs.readFileSync(schemaPath, "utf-8"));

// Build flat list of all level-4 accounts for the prompt
function flattenAccounts(schema) {
  const accounts = [];
  for (const s1 of schema.struktura) {
    const p1 = s1.poziom_1;
    for (const s2 of s1.poziom_2) {
      for (const s3 of s2.poziom_3) {
        const items = s3.poziom_4 || [];
        for (const s4 of items) {
          accounts.push({
            kod: s4.kod,
            nazwa: s4.nazwa,
            typ: s4.typ,
            sciezka: `${p1.nazwa} > ${s2.nazwa} > ${s3.nazwa}`,
          });
        }
      }
    }
  }
  return accounts;
}

// Parse KSeF XML without external dependency
function parseKsefXml(xmlString) {
  // Strip namespace prefixes for simpler parsing
  const xml = xmlString.replace(/<\?xml[^?]*\?>/g, "");

  const getTag = (src, tag) => {
    const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "g");
    const matches = [];
    let m;
    while ((m = re.exec(src)) !== null) matches.push(m[1]);
    return matches;
  };

  const getFirst = (src, tag) => {
    const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`);
    const m = src.match(re);
    return m ? m[1].trim() : "";
  };

  // Invoice header
  const nrFaktury = getFirst(xml, "P_2");
  const dataWystawienia = getFirst(xml, "P_1");
  const terminPlatnosci = getFirst(xml, "P_6");
  const waluta = getFirst(xml, "KodWaluty");
  const nettoRazem = getFirst(xml, "P_13_1");
  const vatRazem = getFirst(xml, "P_14_1");
  const bruttoRazem = getFirst(xml, "P_15");

  // Seller (Podmiot1)
  const podmiot1Block = getTag(xml, "Podmiot1")[0] || "";
  const sprzedawcaNip = getFirst(podmiot1Block, "NIP");
  const sprzedawcaNazwa = getFirst(podmiot1Block, "Nazwa");

  // Buyer (Podmiot2)
  const podmiot2Block = getTag(xml, "Podmiot2")[0] || "";
  const nabywcaNip = getFirst(podmiot2Block, "NIP");
  const nabywcaNazwa = getFirst(podmiot2Block, "Nazwa");

  // Line items
  const wiersze = getTag(xml, "FaWiersz");
  const pozycje = wiersze.map((w) => ({
    nr: getFirst(w, "NrWierszaFa"),
    opis: getFirst(w, "P_7"),
    jm: getFirst(w, "P_8A"),
    ilosc: getFirst(w, "P_8B"),
    cenaJedn: getFirst(w, "P_9A"),
    wartosc: getFirst(w, "P_11"),
    stawkaVat: getFirst(w, "P_12"),
  }));

  return {
    nrFaktury,
    dataWystawienia,
    terminPlatnosci,
    waluta,
    nettoRazem,
    vatRazem,
    bruttoRazem,
    sprzedawca: { nip: sprzedawcaNip, nazwa: sprzedawcaNazwa },
    nabywca: { nip: nabywcaNip, nazwa: nabywcaNazwa },
    pozycje,
  };
}

app.use(express.static(path.join(__dirname, "public")));
app.use(express.json());

// Upload and parse XML
app.post("/api/parse", upload.single("faktura"), (req, res) => {
  try {
    const xmlString = req.file.buffer.toString("utf-8");
    const faktura = parseKsefXml(xmlString);
    res.json({ ok: true, faktura });
  } catch (err) {
    res.status(400).json({ ok: false, error: "Błąd parsowania XML: " + err.message });
  }
});

// Ask LLM for controlling classification
app.post("/api/classify", async (req, res) => {
  try {
    const { faktura, apiKey } = req.body;
    if (!apiKey) {
      return res.status(400).json({ ok: false, error: "Brak klucza API Anthropic" });
    }

    const client = new Anthropic({ apiKey });
    const accounts = flattenAccounts(controllingSchema);

    const accountsList = accounts
      .map((a) => `  ${a.kod} — ${a.nazwa} (${a.typ}) [${a.sciezka}]`)
      .join("\n");

    const invoiceContext = `FAKTURA: ${faktura.nrFaktury}
Sprzedawca: ${faktura.sprzedawca.nazwa} (NIP: ${faktura.sprzedawca.nip})
Nabywca: ${faktura.nabywca.nazwa} (NIP: ${faktura.nabywca.nip})
Data: ${faktura.dataWystawienia}, Waluta: ${faktura.waluta}
Netto: ${faktura.nettoRazem}, VAT: ${faktura.vatRazem}, Brutto: ${faktura.bruttoRazem}`;

    const lines = faktura.pozycje
      .map(
        (p) =>
          `  Poz. ${p.nr}: "${p.opis}" | ${p.ilosc} ${p.jm} × ${p.cenaJedn} = ${p.wartosc} PLN (VAT ${p.stawkaVat}%)`
      )
      .join("\n");

    const systemPrompt = `Jesteś ekspertem od controllingu i dekretacji kosztów w firmie filmowej CineVision Sp. z o.o.
Twoim zadaniem jest przypisanie każdej pozycji faktury do najbardziej odpowiedniego konta kontrolingowego (MPK).

SCHEMAT KONTROLINGOWY (konta poziomu 4 — docelowe):
${accountsList}

ZASADY:
1. Dla każdej pozycji faktury zaproponuj NAJLEPSZE konto kontrolingowe.
2. Jeśli istnieje więcej niż jedno pasujące konto, podaj do 3 propozycji w kolejności od najbardziej prawdopodobnej, z procentowym prawdopodobieństwem.
3. Uzasadnij swój wybór krótko (1-2 zdania).
4. Weź pod uwagę kontekst całej faktury (kto wystawił, czego dotyczy).

Odpowiedz WYŁĄCZNIE w formacie JSON (bez markdown):
{
  "pozycje": [
    {
      "nr": 1,
      "opis_pozycji": "...",
      "propozycje": [
        {
          "kod": "XXX-YYY-ZZZ-AAA",
          "nazwa": "...",
          "prawdopodobienstwo": 95,
          "uzasadnienie": "..."
        }
      ]
    }
  ]
}`;

    const userMessage = `${invoiceContext}\n\nPOZYCJE FAKTURY:\n${lines}`;

    const response = await client.messages.create({
      model: "claude-sonnet-4-20250514",
      max_tokens: 4096,
      system: systemPrompt,
      messages: [{ role: "user", content: userMessage }],
    });

    const text = response.content[0].text;
    let result;
    try {
      result = JSON.parse(text);
    } catch {
      // Try to extract JSON from the response
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      result = jsonMatch ? JSON.parse(jsonMatch[0]) : { raw: text };
    }

    res.json({ ok: true, result });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Błąd klasyfikacji: " + err.message });
  }
});

const PORT = process.env.PORT || 3002;
app.listen(PORT, () => {
  console.log(`DEKRET app running at http://localhost:${PORT}`);
});
