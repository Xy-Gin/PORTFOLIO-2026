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
    timeStyle: "medium",
  }).format(new Date(quando * 1000));
  const importo = new Intl.NumberFormat("it-IT", {
    style: "currency",
    currency: (sessione.currency || "eur").toUpperCase(),
  }).format((sessione.amount_total || 0) / 100);

  const risposte = (sessione.custom_fields || []).map((campo) => {
    const domanda = campo.label?.custom || campo.key;
    const valore = campo.dropdown?.value ?? campo.text?.value ?? campo.numeric?.value ?? "";
    const opzione = campo.dropdown?.options?.find((o) => o.value === valore);
    return { domanda, risposta: opzione?.label || valore || "—" };
  });
  const sceltaInizio = (sessione.custom_fields || []).find((c) => c.key === "inizioimmediato")?.dropdown?.value;
  const privatoSubito = sceltaInizio === "privatosubito";

  const pdf = await env.ASSETS.fetch(new Request(new URL(env.TERMINI_PDF, "https://assets.local")));
  if (!pdf.ok) throw new Error(`PDF dei Termini non trovato: ${env.TERMINI_PDF}`);
  const pdfBase64 = base64(await pdf.arrayBuffer());

  const righe = [
    ["Committente", nome],
    ["Email", cliente.email],
    cliente.phone ? ["Telefono", cliente.phone] : null,
    cliente.address ? ["Indirizzo di fatturazione", formattaIndirizzo(cliente.address)] : null,
    ["Importo pagato", importo],
    ["Data e ora di accettazione e pagamento", dataOra],
    ["Termini di servizio", "accettati (dichiarazioni 1, 2 e 3), versione del 14 dicembre 2026"],
    ...risposte.map((r) => [r.domanda, r.risposta]),
    ["Riferimento pagamento", sessione.id],
  ].filter(Boolean);

  const linkDati = `${SITO}/dati-fatturazione/?session_id=${encodeURIComponent(sessione.id)}`;

  const notaRecesso = sceltaInizio === "impresa"
    ? ""
    : privatoSubito
    ? "Hai chiesto che i lavori inizino subito: come previsto dall'art. 12 dei Termini, se recedi entro 14 giorni corrispondi solo il servizio già prestato e, a servizio completato, il diritto di recesso non è più esercitabile."
    : "Se sei un consumatore puoi recedere entro 14 giorni dalla conclusione del contratto, come spiegato all'art. 12 dei Termini, anche con il modulo dell'Allegato C.";

  const testo = [
    `Gentile ${nome},`,
    "",
    "grazie per il pagamento!",
    "",
    "Ultimo passo: inserisci i dati per la fattura (meno di un minuto). Se lo hai già fatto, ignora questo passaggio.",
    linkDati,
    "",
    "Con questa email ti confermo la conclusione del contratto e ti invio, in allegato, una copia in PDF dei Termini di servizio che hai accettato. Quella versione resta valida per questo contratto anche se la pagina online viene aggiornata in seguito.",
    "",
    "Riepilogo",
    ...righe.map(([k, v]) => `- ${k}: ${v}`),
    "",
    ...(notaRecesso ? [notaRecesso, ""] : []),
    "Ti contatterò a breve per iniziare. Per qualsiasi domanda puoi rispondere a questa email.",
    "",
    "Luca Bagnarol · Gianni.automazioni",
    "P.IVA 02009930930 · Viale San Giovanni 88/1, 33078 San Vito al Tagliamento (PN)",
    `Termini: ${SITO}/termini/`,
    `Privacy: ${SITO}/privacy/`,
  ].join("\n");

  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.55;color:#1d1a16;max-width:620px">
<p>Gentile ${esc(nome)},</p>
<p style="font-size:22px;font-weight:bold;margin:18px 0 6px">Grazie per il pagamento!</p>
<p style="margin:0 0 18px">Ultimo passo: inserisci i dati per la fattura. Ci vuole meno di un minuto.</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 8px"><tr><td align="center" bgcolor="#1f9d55" style="border-radius:12px">
<a href="${esc(linkDati)}" style="display:block;padding:18px 34px;font-size:19px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:12px;background:#1f9d55">Inserisci i dati per la fattura</a>
</td></tr></table>
<p style="color:#6f675c;font-size:13px;margin:0 0 24px">Se lo hai già fatto, ignora questo passaggio.</p>
<p>Con questa email ti confermo la conclusione del contratto e ti invio, in allegato, una copia in PDF dei <strong>Termini di servizio</strong> che hai accettato. Quella versione resta valida per questo contratto anche se la pagina online viene aggiornata in seguito.</p>
<h3 style="margin:22px 0 8px">Riepilogo</h3>
<table style="border-collapse:collapse;width:100%">${righe
    .map(
      ([k, v]) =>
        `<tr><td style="padding:6px 10px 6px 0;border-bottom:1px solid #e5e0d6;color:#6f675c;vertical-align:top">${esc(k)}</td><td style="padding:6px 0;border-bottom:1px solid #e5e0d6;vertical-align:top">${esc(v)}</td></tr>`,
    )
    .join("")}</table>
${notaRecesso ? `<p>${esc(notaRecesso)}</p>` : ""}
<p>Ti contatterò a breve per iniziare. Per qualsiasi domanda puoi rispondere a questa email.</p>
<p style="color:#6f675c;font-size:13px">Luca Bagnarol · Gianni.automazioni<br>P.IVA 02009930930 · Viale San Giovanni 88/1, 33078 San Vito al Tagliamento (PN)<br>
<a href="${SITO}/termini/">Termini di servizio</a> · <a href="${SITO}/privacy/">Informativa privacy</a></p>
</div>`;

  await WorkerMailer.send(
    smtp(env),
    {
      from: { name: "Luca Bagnarol · Gianni.automazioni", email: env.GMAIL_USER },
      to: { name: nome, email: cliente.email },
      bcc: env.COPIA_A ? [env.COPIA_A] : undefined,
      subject: "Grazie per il pagamento – conferma del contratto",
      text: testo,
      html,
      attachments: [
        {
          filename: "Termini_di_servizio_14-12-2026.pdf",
          content: pdfBase64,
          mimeType: "application/pdf",
        },
      ],
    },
  );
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
