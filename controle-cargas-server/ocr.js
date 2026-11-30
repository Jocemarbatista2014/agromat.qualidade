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

async function ocrImages(buffers, cacheDir, psm) {
  const w = await getWorker(cacheDir);
  await w.setParameters({ tessedit_pageseg_mode: String(psm || 3), preserve_interword_spaces: "1" });
  const out = [];
  for (const b of buffers) { const r = await w.recognize(b); out.push(r.data.text || ""); }
  return out.join("\n");
}

const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase();
const PLACA = /\b([A-Z]{3})\s*[-.]?\s*(\d[A-Z0-9]\d{2})\b/g;

const L2D = { O: "0", Q: "0", D: "0", I: "1", L: "1", Z: "2", S: "5", B: "8", G: "6", T: "7" };
const D2L = { 0: "O", 1: "I", 2: "Z", 5: "S", 8: "B", 6: "G", 7: "T", 4: "A" };
/* corrige confusões comuns do OCR conforme a posição: LLL N (L ou N) NN */
function fixPlate(tok) {
  if (tok.length !== 7) return null;
  let out = "";
  for (let i = 0; i < 7; i++) {
    const ch = tok[i];
    if (i < 3) { if (/[A-Z]/.test(ch)) out += ch; else if (D2L[ch]) out += D2L[ch]; else return null; }
    else if (i === 4) { out += /[A-Z0-9]/.test(ch) ? ch : ""; if (out.length !== 5) return null; }
    else { if (/\d/.test(ch)) out += ch; else if (L2D[ch]) out += L2D[ch]; else return null; }
  }
  return out;
}
function plates(text) {
  const t = norm(text).replace(/[|]/g, "I");
  const found = []; let m;
  PLACA.lastIndex = 0;
  while ((m = PLACA.exec(t))) {
    const p = m[1] + m[2];
    if (/^[A-Z]{3}\d[A-Z0-9]\d{2}$/.test(p) && !found.some((x) => x.p === p)) found.push({ p, i: m.index });
  }
  if (!found.length) {
    /* tentativa tolerante: sequências de 7 caracteres (com hífen/espaço) perto da palavra PLACA */
    const rx = /([A-Z0-9]{3})[\s.\-]{0,2}([A-Z0-9]{4})/g;
    while ((m = rx.exec(t))) {
      const ctx = t.slice(Math.max(0, m.index - 40), m.index);
      if (!/(PLACA|CAVALO|TRATOR|VEICULO|CARRETA)/.test(ctx)) continue;
      const p = fixPlate(m[1] + m[2]);
      if (p && !found.some((x) => x.p === p)) found.push({ p, i: m.index, aprox: true });
    }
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
    if ((lab || ps[0]).aprox) avisos.push("Placa lida com correção automática de letras/números: confira.");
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
  let text = await ocrImages(buffers, cacheDir, 3);
  if (!text.trim()) throw Object.assign(new Error("sem texto"), { code: "no_text" });
  let res = parseOrdem(text);
  if (!res.placa) {
    /* segunda leitura em modo "texto esparso", melhor para formulários e fotos */
    const t2 = await ocrImages(buffers, cacheDir, 11);
    const r2 = parseOrdem(t2 + "\n" + text);
    if (r2.placa) res = r2;
    else console.error("ocr: placa não encontrada. Texto lido (início):", JSON.stringify(text.slice(0, 700)));
  }
  return res;
}
module.exports = { lerOrdem, parseOrdem };
