"use strict";
/* Leitura da ordem de carregamento por OCR (gratuita, sem chave): tesseract.js + regras de texto. */
const path = require("path");
const fs = require("fs");

let workerP = null;
function getWorker(cacheDir) {
  if (!workerP) {
    workerP = (async () => {
      const { createWorker } = require("tesseract.js");
      fs.mkdirSync(cacheDir, { recursive: true });
      return createWorker("por", 1, { cachePath: cacheDir, logger: () => {} });
    })().catch((e) => { workerP = null; throw e; });
  }
  return workerP;
}

async function ocrImages(buffers, cacheDir) {
  const w = await getWorker(cacheDir);
  const out = [];
  for (const b of buffers) { const r = await w.recognize(b); out.push(r.data.text || ""); }
  return out.join("\n");
}

const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase();
const PLACA = /\b([A-Z]{3})\s*[-.]?\s*(\d[A-Z0-9]\d{2})\b/g;

function plates(text) {
  const t = norm(text).replace(/[|]/g, "I");
  const found = []; let m;
  PLACA.lastIndex = 0;
  while ((m = PLACA.exec(t))) {
    const p = m[1] + m[2];
    if (/^[A-Z]{3}\d[A-Z0-9]\d{2}$/.test(p) && found.indexOf(p) < 0) found.push({ p, i: m.index });
  }
  return found;
}

function labeled(lines, rx) {
  for (let i = 0; i < lines.length; i++) {
    const m = rx.exec(norm(lines[i]));
    if (m) {
      let v = lines[i].slice(m.index + m[0].length).replace(/^[\s:.\-–]+/, "").trim();
      if (!v && lines[i + 1]) v = lines[i + 1].trim();
      if (v) return v.replace(/\s{2,}.*$/, "").trim();
    }
  }
  return null;
}

function parseNumberBR(s) {
  const t = String(s).replace(/[^\d.,]/g, "");
  if (!t) return null;
  if (t.indexOf(",") >= 0) return Number(t.replace(/\./g, "").replace(",", "."));
  if (/^\d{1,3}(\.\d{3})+$/.test(t)) return Number(t.replace(/\./g, ""));
  return Number(t);
}

function parseOrdem(text) {
  const avisos = ["Leitura por OCR gratuito: confira todos os campos antes de salvar."];
  const lines = String(text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const T = norm(text);

  let placa = null;
  const ps = plates(text);
  if (ps.length) {
    const lab = ps.find((x) => /(CAVALO|TRATOR|PLACA)/.test(T.slice(Math.max(0, x.i - 40), x.i)));
    placa = (lab || ps[0]).p;
    if (ps.length > 1) avisos.push("Outras placas no documento: " + ps.filter((x) => x.p !== placa).map((x) => x.p).join(", ") + ".");
  } else avisos.push("Placa não encontrada.");

  let pesoKg = null, pesoTipo = null;
  const wr = /(CAPACIDADE|PESO\s+LIQUIDO|PESO\s+BRUTO|PESO\s+DA\s+CARGA|PESO|QUANTIDADE|VOLUME|TARA)[^\d\n]{0,25}([\d.,]+)\s*(KG|QUILOS?|TON(?:ELADAS?)?|T\b)?/g;
  let m, best = null;
  while ((m = wr.exec(T))) {
    let n = parseNumberBR(m[2]); if (!(n > 0)) continue;
    const un = m[3] || "";
    if (/^T/.test(un)) n *= 1000;
    else if (!un && n < 100) n *= 1000; // "37" ou "37,5" sem unidade → toneladas
    if (n < 1000 || n > 80000) continue;
    if (/TARA/.test(m[1])) continue;
    best = { n: Math.round(n), tipo: m[1].toLowerCase().replace(/\s+/g, " ") }; break;
  }
  if (best) { pesoKg = best.n; pesoTipo = best.tipo; } else avisos.push("Peso não encontrado.");

  let produto = null;
  if (/\bSOJA\b/.test(T)) produto = "Soja"; else if (/\bMILHO\b/.test(T)) produto = "Milho";
  else if (/\bFARELO\b/.test(T)) produto = "Farelo"; else if (/\b(OLEO|OLEO DEGOMADO)\b/.test(T)) produto = "Óleo";
  else avisos.push("Produto não identificado.");

  const clean = (v) => (v ? v.replace(/[_|]+/g, " ").replace(/\s{2,}/g, " ").trim() : null);
  const transportadora = clean(labeled(lines, /\b(TRANSPORTADORA|TRANSPORTADOR|EMPRESA TRANSPORTADORA)\b/));
  const motorista = clean(labeled(lines, /\b(MOTORISTA|CONDUTOR)\b/));
  const origem = clean(labeled(lines, /\b(ORIGEM|PROCEDENCIA|LOCAL (DE )?CARREGAMENTO|REMETENTE)\b/));
  const destino = clean(labeled(lines, /\b(DESTINO|DESTINATARIO|LOCAL (DE )?DESCARGA)\b/));
  let numeroOrdem = null;
  const nm = /(ORDEM\s+DE\s+CARREGAMENTO|\bOC\b|\bORDEM)\s*(?:N[O°º.]*|NUMERO)?\s*[:.\-]?\s*(\d[\d./-]{2,})/.exec(T);
  if (nm) numeroOrdem = nm[2].replace(/[./-]+$/, "");
  if (!transportadora) avisos.push("Transportadora não encontrada.");
  if (!motorista) avisos.push("Motorista não encontrado.");
  return { placa, pesoKg, pesoTipo, transportadora, motorista, produto, origem, destino, numeroOrdem, avisos };
}

async function lerOrdem(buffers, cacheDir) {
  const text = await ocrImages(buffers, cacheDir);
  if (!text.trim()) throw Object.assign(new Error("sem texto"), { code: "no_text" });
  return parseOrdem(text);
}
module.exports = { lerOrdem, parseOrdem };
