// Worker del sito: serve le pagine statiche e, dopo ogni pagamento Stripe,
// invia al cliente l'email di conferma con il PDF dei Termini accettati.
//
// Segreti da impostare su Cloudflare (Impostazioni > Variabili e segreti):
//   STRIPE_WEBHOOK_SECRET  chiave di firma del webhook Stripe (whsec_...)
//   GMAIL_APP_PASSWORD     password per le app dell'account Gmail mittente
// Variabili in wrangler.jsonc: GMAIL_USER, COPIA_A, TERMINI_PDF.

import { WorkerMailer } from "worker-mailer";

const WEBHOOK_PATH = "/api/stripe-webhook";
const DATI_PATH = "/api/dati-fatturazione";
const SITO = "https://portfolio-2026.bagnarolluca.workers.dev";
const TOLLERANZA_FIRMA_SEC = 300;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === WEBHOOK_PATH) {
      if (request.method !== "POST") return new Response("Metodo non consentito", { status: 405 });
      return gestisciWebhook(request, env);
    }
    if (url.pathname === DATI_PATH) {
      if (request.method !== "POST") return new Response("Metodo non consentito", { status: 405 });
      return gestisciDatiFatturazione(request, env);
    }
    return env.ASSETS.fetch(request);
  },
};

async function gestisciWebhook(request, env) {
  const corpo = await request.text();
  const firma = request.headers.get("stripe-signature") || "";

  if (!env.STRIPE_WEBHOOK_SECRET || !(await firmaValida(corpo, firma, env.STRIPE_WEBHOOK_SECRET))) {
    return new Response("Firma non valida", { status: 400 });
  }

  const evento = JSON.parse(corpo);
  const tipiGestiti = ["checkout.session.completed", "checkout.session.async_payment_succeeded"];
  if (!tipiGestiti.includes(evento.type)) return new Response("Ignorato", { status: 200 });

  const sessione = evento.data.object;

  // Con un pagamento differito (es. bonifico SEPA) la sessione si completa prima
  // che arrivino i soldi: in quel caso aspettiamo l'evento async_payment_succeeded.
  if (sessione.payment_status !== "paid" && sessione.payment_status !== "no_payment_required") {
    return new Response("In attesa del pagamento", { status: 200 });
  }
  // Solo i pagamenti in cui il cliente ha accettato i Termini.
  if (sessione.consent?.terms_of_service !== "accepted") {
    return new Response("Nessuna accettazione dei Termini", { status: 200 });
  }
  const emailCliente = sessione.customer_details?.email;
  if (!emailCliente) return new Response("Email del cliente mancante", { status: 200 });

  try {
    await inviaConferma(sessione, evento.created, env);
  } catch (err) {
    console.error("Invio email fallito", sessione.id, err);
    // Un errore fa riprovare Stripe automaticamente più tardi.
    return new Response("Invio email fallito", { status: 500 });
  }
  return new Response("Email inviata", { status: 200 });
}

// Verifica della firma Stripe (schema v1: HMAC-SHA256 di "timestamp.corpo").
async function firmaValida(corpo, intestazione, segreto) {
  const parti = {};
  const firme = [];
  for (const pezzo of intestazione.split(",")) {
    const [k, v] = pezzo.split("=");
    if (k === "t") parti.t = v;
    if (k === "v1") firme.push(v);
  }
  if (!parti.t || firme.length === 0) return false;
  if (Math.abs(Date.now() / 1000 - Number(parti.t)) > TOLLERANZA_FIRMA_SEC) return false;

  const chiave = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(segreto),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", chiave, new TextEncoder().encode(`${parti.t}.${corpo}`));
  const atteso = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return firme.some((f) => confrontoSicuro(f, atteso));
}

function confrontoSicuro(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function inviaConferma(sessione, quando, env) {
  const cliente = sessione.customer_details || {};
  const nome =
    cliente.business_name || cliente.individual_name || cliente.name || "Cliente";
  const dataOra = new Intl.DateTimeFormat("it-IT", {
    timeZone: "Europe/Rome",
    dateStyle: "long",
    timeStyle: "short",
  }).format(new Date(quando * 1000));
  const euro = (centesimi) =>
    new Intl.NumberFormat("it-IT", { style: "currency", currency: (sessione.currency || "eur").toUpperCase() }).format(
      (centesimi || 0) / 100,
    );
  const importo = euro(sessione.amount_total);

  // Le scelte arrivano dalle tendine di Stripe (link vecchi) oppure dalla pagina /paga/,
  // che le passa a Stripe in client_reference_id.
  const risposte = (sessione.custom_fields || []).length
    ? sessione.custom_fields.map((campo) => {
        const domanda = campo.label?.custom || campo.key;
        const valore = campo.dropdown?.value ?? campo.text?.value ?? campo.numeric?.value ?? "";
        const opzione = campo.dropdown?.options?.find((o) => o.value === valore);
        return { chiave: campo.key, domanda, valore, risposta: opzione?.label || valore || "—" };
      })
    : scelteDaPaginaPaga(sessione.client_reference_id);
  const sceltaInizio = risposte.find((r) => r.chiave === "inizioimmediato")?.valore;
  const approvato = risposte.find((r) => r.chiave === "approvazione1341")?.valore === "approvo";
  const privatoSubito = sceltaInizio === "privatosubito";

  // Cosa ha comprato: righe d'ordine lette da Stripe (servono una chiave API in sola lettura).
  const acquisti = (await leggiRighe(sessione.id, env)).map((r) => {
    const ricorrente = r.price?.recurring;
    const ogni = ricorrente ? periodo(ricorrente.interval, ricorrente.interval_count) : "";
    return {
      nome: (r.quantity > 1 ? `${r.quantity} × ` : "") + (r.description || "Servizio"),
      prezzo: ricorrente ? `${euro(r.amount_total)} ${ogni}` : euro(r.amount_total),
      abbonamento: Boolean(ricorrente),
    };
  });
  const haAbbonamento = acquisti.some((x) => x.abbonamento) || sessione.mode === "subscription";

  const pdf = await env.ASSETS.fetch(new Request(new URL(env.TERMINI_PDF, "https://assets.local")));
  if (!pdf.ok) throw new Error(`PDF dei Termini non trovato: ${env.TERMINI_PDF}`);
  const pdfBase64 = base64(await pdf.arrayBuffer());

  const linkDati = `${SITO}/dati-fatturazione/?session_id=${encodeURIComponent(sessione.id)}`;

  const notaRecesso = sceltaInizio === "impresa"
    ? ""
    : privatoSubito
    ? "Hai chiesto di iniziare subito: se recedi entro 14 giorni paghi solo il lavoro già fatto (art. 12)."
    : "Se sei un privato puoi recedere entro 14 giorni (art. 12 e modulo dell'Allegato C).";

  const scelte = risposte
    .filter((r) => r.chiave !== "approvazione1341" && r.risposta !== "—")
    .map((r) => `${r.chiave === "usoia" ? "Uso dell'IA" : r.chiave === "inizioimmediato" ? "Inizio lavori" : r.domanda}: ${r.risposta}`);
  const dettagli = [
    `Pagato il ${dataOra}`,
    [nome, cliente.email, cliente.phone, cliente.address ? formattaIndirizzo(cliente.address) : ""].filter(Boolean).join(" · "),
    approvato
      ? "Termini accettati, compresa l'approvazione degli artt. 1341-1342 c.c. (PDF in allegato)"
      : "Termini accettati (PDF in allegato). Approvazione artt. 1341-1342 c.c.: non indicata",
    ...scelte,
    notaRecesso,
    `Rif. ${sessione.id}`,
  ].filter(Boolean);

  const testo = [
    `Grazie per il pagamento, ${nome}!`,
    "",
    "HAI ACQUISTATO",
    ...(acquisti.length ? acquisti.map((x) => `- ${x.nome}: ${x.prezzo}`) : [haAbbonamento ? "- Servizio con abbonamento" : "- Servizio"]),
    `Pagato oggi: ${importo}`,
    ...(haAbbonamento ? ["L'abbonamento si rinnova in automatico sulla stessa carta; puoi disdirlo quando vuoi rispondendo a questa email."] : []),
    "",
    "Ultimo passo: inserisci i dati per la fattura (1 minuto):",
    linkDati,
    "",
    ...dettagli,
    "",
    "Luca Bagnarol · Gianni.automazioni · P.IVA 02009930930",
    `Termini: ${SITO}/termini/ · Privacy: ${SITO}/privacy/`,
  ].join("\n");

  const rigaAcquisto = (x) =>
    `<tr><td style="padding:10px 0;border-bottom:1px solid #e5e0d6;font-size:16px">${esc(x.nome)}${x.abbonamento ? ' <span style="display:inline-block;margin-left:6px;padding:2px 8px;border-radius:999px;background:#e8f5ee;color:#1f7a45;font-size:12px;font-weight:bold">abbonamento</span>' : ""}</td><td align="right" style="padding:10px 0 10px 12px;border-bottom:1px solid #e5e0d6;font-size:16px;font-weight:bold;white-space:nowrap">${esc(x.prezzo)}</td></tr>`;

  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#1d1a16;max-width:560px">
<p style="font-size:24px;font-weight:bold;margin:8px 0 20px">Grazie per il pagamento, ${esc(nome)}!</p>
<div style="border:1px solid #e5e0d6;border-radius:12px;padding:6px 18px 14px;margin:0 0 22px">
<p style="font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#6f675c;margin:12px 0 2px">Hai acquistato</p>
<table role="presentation" style="border-collapse:collapse;width:100%">${
    acquisti.length
      ? acquisti.map(rigaAcquisto).join("")
      : rigaAcquisto({ nome: haAbbonamento ? "Servizio con abbonamento" : "Servizio", prezzo: importo, abbonamento: haAbbonamento })
  }
<tr><td style="padding:12px 0 0;font-size:16px">Pagato oggi</td><td align="right" style="padding:12px 0 0 12px;font-size:22px;font-weight:bold;white-space:nowrap">${esc(importo)}</td></tr></table>
${haAbbonamento ? '<p style="font-size:13px;color:#6f675c;margin:10px 0 0">L\'abbonamento si rinnova in automatico sulla stessa carta. Puoi disdirlo quando vuoi rispondendo a questa email.</p>' : ""}
</div>
<p style="margin:0 0 12px">Ultimo passo: i dati per la fattura (1 minuto).</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 28px"><tr><td align="center" bgcolor="#1f9d55" style="border-radius:12px">
<a href="${esc(linkDati)}" style="display:block;padding:18px 34px;font-size:19px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:12px;background:#1f9d55">Inserisci i dati per la fattura</a>
</td></tr></table>
<p style="font-size:12px;line-height:1.6;color:#8a8276;margin:0 0 14px">${dettagli.map(esc).join("<br>")}</p>
<p style="font-size:12px;color:#8a8276;margin:0">Luca Bagnarol · Gianni.automazioni · P.IVA 02009930930<br>
<a href="${SITO}/termini/" style="color:#8a8276">Termini</a> · <a href="${SITO}/privacy/" style="color:#8a8276">Privacy</a> · per domande rispondi a questa email</p>
</div>`;

  await WorkerMailer.send(
    smtp(env),
    {
      from: { name: "Luca Bagnarol · Gianni.automazioni", email: env.GMAIL_USER },
      to: { name: nome, email: cliente.email },
      bcc: env.COPIA_A ? [env.COPIA_A] : undefined,
      subject: `Grazie per il pagamento – ${importo}`,
      text: testo,
      html,
      attachments: [
        {
          filename: "Termini_di_servizio_14-12-2026_rev2.pdf",
          content: pdfBase64,
          mimeType: "application/pdf",
        },
      ],
    },
  );
}

// Legge le scelte fatte su /paga/: "g1-<approvazione>-<ia>-<inizio>".
const ETICHETTE = {
  approvazione1341: { domanda: "Approvo artt. 2-11 e 13 (artt. 1341-1342 c.c.)", opzioni: { approvo: "Sì, li ho letti e li approvo specificamente" } },
  usoia: { domanda: "Uso dell'IA su materiali e dati (art. 6)", opzioni: { autorizzo: "Autorizzo", nonautorizzo: "Non autorizzo" } },
  inizioimmediato: {
    domanda: "Se privato: inizio immediato lavori (art. 12)",
    opzioni: { impresa: "Impresa o professionista", privatosubito: "Privato: iniziate subito", privatoattendo: "Privato: attendo i 14 giorni" },
  },
};

function scelteDaPaginaPaga(riferimento) {
  const parti = String(riferimento || "").split("-");
  if (parti[0] !== "g1" || parti.length !== 4) return [];
  return ["approvazione1341", "usoia", "inizioimmediato"].map((chiave, i) => {
    const valore = parti[i + 1];
    const { domanda, opzioni } = ETICHETTE[chiave];
    return opzioni[valore]
      ? { chiave, domanda, valore, risposta: opzioni[valore] }
      : { chiave, domanda, valore: "", risposta: "—" };
  });
}

async function leggiRighe(sessionId, env) {
  if (!env.STRIPE_API_KEY) return [];
  try {
    const r = await fetch(`${env.STRIPE_API_BASE || "https://api.stripe.com"}/v1/checkout/sessions/${encodeURIComponent(sessionId)}/line_items?limit=20`, {
      headers: { Authorization: `Bearer ${env.STRIPE_API_KEY}` },
    });
    if (!r.ok) throw new Error(`Stripe ${r.status}`);
    return (await r.json()).data || [];
  } catch (err) {
    console.error("Righe d'ordine non lette", sessionId, err);
    return [];
  }
}

function periodo(intervallo, quanti = 1) {
  const nomi = { day: ["al giorno", "giorni"], week: ["a settimana", "settimane"], month: ["al mese", "mesi"], year: ["all'anno", "anni"] };
  const [uno, molti] = nomi[intervallo] || ["", intervallo];
  return quanti > 1 ? `ogni ${quanti} ${molti}` : uno;
}

function formattaIndirizzo(a) {
  const pulisci = (x) => String(x || "").trim();
  const righe = [pulisci(a.line1)];
  if (pulisci(a.line2) && pulisci(a.line2).toLowerCase() !== righe[0].toLowerCase()) righe.push(pulisci(a.line2));
  const citta = [pulisci(a.postal_code), pulisci(a.city), a.state ? `(${pulisci(a.state)})` : ""].filter(Boolean).join(" ");
  return [...righe, citta, a.country && a.country !== "IT" ? a.country : ""].filter(Boolean).join(", ");
}

function smtp(env) {
  return {
    host: env.SMTP_HOST || "smtp.gmail.com",
    port: Number(env.SMTP_PORT || 465),
    secure: !env.SMTP_HOST, // TLS sempre attivo con Gmail; SMTP_HOST serve solo per le prove in locale
    startTls: !env.SMTP_HOST,
    authType: "plain",
    credentials: { username: env.GMAIL_USER, password: env.GMAIL_APP_PASSWORD },
  };
}

// Modulo /dati-fatturazione/: il cliente aggiunge i dati fiscali che Stripe non raccoglie
// e Luca li riceve per email.
async function gestisciDatiFatturazione(request, env) {
  const dati = await request.formData();
  const campo = (k, max = 120) => String(dati.get(k) || "").trim().slice(0, max);

  // Campo trappola per i bot: le persone non lo vedono.
  if (campo("sito_web")) return Response.redirect(`${SITO}/dati-fatturazione/grazie/`, 303);

  const sessionId = campo("session_id", 200);
  const tipo = campo("tipo") === "impresa" ? "impresa" : "privato";
  const cf = campo("codice_fiscale", 16).toUpperCase().replace(/\s/g, "");
  const denominazione = campo("denominazione");
  const cfPiva = campo("cf_piva", 16).toUpperCase().replace(/\s/g, "").replace(/^IT(?=[0-9]{11}$)/, "");
  const indirizzo = campo("indirizzo");
  const cap = campo("cap", 5);
  const citta = campo("citta", 80);
  const destinatario = campo("destinatario");
  const pec = destinatario.includes("@") ? destinatario : "";
  const sdi = pec ? "" : destinatario.toUpperCase().replace(/\s/g, "");

  const errori = [];
  if (!/^cs_(live|test)_[A-Za-z0-9]+$/.test(sessionId)) errori.push("riferimento del pagamento mancante");
  if (tipo === "privato") {
    if (!/^[A-Z0-9]{16}$/.test(cf)) errori.push("codice fiscale non valido (16 caratteri)");
  } else {
    if (!denominazione) errori.push("ragione sociale mancante");
    if (!/^([0-9]{11}|[A-Z0-9]{16})$/.test(cfPiva)) errori.push("codice fiscale o P.IVA non valido (11 cifre o 16 caratteri)");
    if (!indirizzo || !citta) errori.push("indirizzo della sede incompleto");
    if (!/^[0-9]{5}$/.test(cap)) errori.push("CAP non valido (5 cifre)");
    if (sdi && !/^[A-Z0-9]{7}$/.test(sdi)) errori.push("codice SDI non valido (7 caratteri) o PEC senza @");
  }
  if (errori.length) {
    return new Response(
      `<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="font-family:system-ui;max-width:560px;margin:10vh auto;padding:0 5vw;line-height:1.6"><h1>Controlla i dati</h1><p>${errori.map(esc).join("<br>")}</p><p><a href="javascript:history.back()">Torna indietro e correggi</a></p>`,
      { status: 400, headers: { "content-type": "text/html; charset=utf-8" } },
    );
  }

  // Righe già nell'ordine dei campi della fattura elettronica (cessionario/committente).
  const righe =
    tipo === "privato"
      ? [
          ["Tipo", "Privato (consumatore)"],
          ["Codice fiscale", cf],
          ["Codice destinatario", "0000000"],
        ]
      : [
          ["Tipo", "Impresa o ente"],
          ["Denominazione", denominazione],
          ["Codice fiscale o P.IVA", cfPiva],
          ["Sede", `${indirizzo}, ${cap} ${citta}`],
          ["Codice destinatario", sdi || "0000000"],
          ["PEC destinatario", pec || "—"],
        ];
  righe.unshift(["Riferimento pagamento Stripe", sessionId]);

  try {
    await WorkerMailer.send(smtp(env), {
      from: { name: "Sito · dati per la fattura", email: env.GMAIL_USER },
      to: env.COPIA_A || env.GMAIL_USER,
      subject: `Dati per la fattura – ${sessionId.slice(-8)}`,
      text: righe.map(([k, v]) => `${k}: ${v}`).join("\n") +
        "\n\nNome, email e indirizzo del cliente sono nell'email di conferma con lo stesso riferimento e su Stripe (Pagamenti).",
    });
  } catch (err) {
    console.error("Invio dati fatturazione fallito", sessionId, err);
    return new Response(
      `<!DOCTYPE html><meta charset="utf-8"><body style="font-family:system-ui;max-width:560px;margin:10vh auto;padding:0 5vw;line-height:1.6"><h1>Qualcosa non ha funzionato</h1><p>Riprova tra poco oppure scrivi i dati a <a href="mailto:gianni.automazioni@gmail.com">gianni.automazioni@gmail.com</a>.</p>`,
      { status: 502, headers: { "content-type": "text/html; charset=utf-8" } },
    );
  }
  return Response.redirect(`${SITO}/dati-fatturazione/grazie/`, 303);
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function base64(buffer) {
  const bytes = new Uint8Array(buffer);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
