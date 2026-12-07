// voz.js: reconocimiento de voz de la versión web (port de voz.py y respuestas.py de Derek).
//
// El niño pulsa el micrófono y dice el nombre de una imagen. El navegador convierte la voz en texto
// (Web Speech API) y `evaluar` decide si corresponde a la imagen correcta, a otra o si no quedó claro.
// Regla de oro para niños: ante la duda es "no_claro" (se pide intentar otra vez); nunca se marca un
// error si no se está seguro, y el silencio nunca quita vidas.
//
// Funciona en Chrome/Edge (Android y escritorio), con permiso de micrófono e internet, y solo en https o
// localhost. En Safari de iPad no es confiable: ahí el botón del micrófono simplemente no aparece.
//
// Estados de un resultado (los mismos que voz.py):
//   "texto"          se entendió algo (r.alternativas trae las posibles transcripciones)
//   "no_entendio"    se oyó algo, pero no se pudo convertir en texto
//   "silencio"       no se oyó a nadie
//   "sin_internet"   el servicio de reconocimiento no respondió
//   "sin_microfono"  no hay micrófono o el niño/tutor no dio permiso

"use strict";

//  respuestas.py
const UMBRAL_ACEPTAR = 0.80;   // qué tanto debe parecerse para darlo por entendido
const MARGEN = 0.10;           // diferencia mínima con la segunda mejor opción

/** Minúsculas, sin tildes y sin signos, pero conservando la ñ: "¡Avión!" -> "avion", "Ñu" -> "ñu". */
function normalizar(texto) {
  let salida = "";
  for (const c of texto.toLowerCase().normalize("NFD")) {
    if (/\p{Mn}/u.test(c)) {                       // marca de acento separada de su letra
      if (c === "̃" && salida.endsWith("n")) salida = salida.slice(0, -1) + "ñ";   // n + tilde = ñ
      continue;
    }
    salida += c;
  }
  return salida.replace(/[^a-z0-9ñ ]/g, " ").replace(/\s+/g, " ").trim();
}

/** Igual que difflib.SequenceMatcher(None, a, b).ratio() de Python (para textos cortos). */
function parecido(a, b) {
  if (!a.length && !b.length) return 1;
  const coincidencias = (alo, ahi, blo, bhi) => {
    if (alo >= ahi || blo >= bhi) return 0;
    let mejorI = alo, mejorJ = blo, mejorK = 0;
    for (let i = alo; i < ahi; i++) {
      for (let j = blo; j < bhi; j++) {
        let k = 0;
        while (i + k < ahi && j + k < bhi && a[i + k] === b[j + k]) k++;
        if (k > mejorK) { mejorI = i; mejorJ = j; mejorK = k; }
      }
    }
    if (!mejorK) return 0;
    return mejorK + coincidencias(alo, mejorI, blo, mejorJ) + coincidencias(mejorI + mejorK, ahi, mejorJ + mejorK, bhi);
  };
  return (2 * coincidencias(0, a.length, 0, b.length)) / (a.length + b.length);
}

/** De 0 a 1: qué tanto lo escuchado contiene o se parece a la palabra. */
function puntajePalabra(escuchado, palabra) {
  if (!escuchado || !palabra) return 0;
  const tokens = escuchado.split(" ");
  if (tokens.includes(palabra)) return 1;                                         // "es una abeja"
  if (tokens.includes(palabra + "s") || tokens.includes(palabra + "es")) return 0.97;   // plural sencillo
  let mejor = parecido(escuchado, palabra);
  for (const t of tokens) mejor = Math.max(mejor, parecido(t, palabra));
  return Math.max(mejor, parecido(tokens.join(""), palabra));                    // "ma ripo sa" -> "maripos a"
}

/** Compara lo que dijo el niño con las palabras de las imágenes en pantalla. -> {estado, opcion, puntaje} */
function evaluar(texto, correcta, opciones) {
  const escuchado = normalizar(texto);
  const puntajes = opciones.map((o) => [o, puntajePalabra(escuchado, normalizar(o))]);
  if (!puntajes.length) return { estado: "no_claro", opcion: null, puntaje: 0 };
  puntajes.sort((x, y) => y[1] - x[1]);
  const [mejor, p] = puntajes[0];
  const segundo = puntajes.length > 1 ? puntajes[1][1] : 0;
  if (p < UMBRAL_ACEPTAR || p - segundo < MARGEN) return { estado: "no_claro", opcion: mejor, puntaje: p };
  return { estado: normalizar(mejor) === normalizar(correcta) ? "correcta" : "incorrecta", opcion: mejor, puntaje: p };
}

/** El reconocedor da varias transcripciones posibles: se usa la primera que se entienda con claridad. */
function evaluarAlternativas(alternativas, correcta, opciones) {
  const veredictos = alternativas.map((t) => evaluar(t, correcta, opciones));
  return veredictos.find((v) => v.estado === "correcta") || veredictos.find((v) => v.estado === "incorrecta")
    || veredictos[0] || { estado: "no_claro", opcion: null, puntaje: 0 };
}

// voz.py
const ESPERA_MAXIMA = 6000;   // ms esperando a que el niño hable antes de rendirse (silencio)
const Reconocimiento = typeof window !== "undefined" ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null;

const Voz = {
  disponible: !!Reconocimiento,   // false = el juego no muestra el botón
  escuchando: false,
  _reconocedor: null,
  _resultado: null,
  _temporizador: null,

  /** Pide escuchar una respuesta. No bloquea. Si ya está escuchando, no hace nada. */
  empezar() {
    if (!this.disponible || this.escuchando) return false;
    this._resultado = null;
    const r = new Reconocimiento();
    r.lang = "es-MX";
    r.interimResults = false;
    r.maxAlternatives = 4;
    r.continuous = false;
    let entregado = false;
    const entregar = (res) => {
      if (entregado || this._reconocedor !== r) return;   // ya hubo respuesta, o se canceló con detener()
      entregado = true;
      clearTimeout(this._temporizador);
      this.escuchando = false;
      this._resultado = res;
    };
    r.onresult = (e) => {
      const alternativas = [...e.results[0]].map((a) => a.transcript).filter((t) => t.trim());
      entregar(alternativas.length ? { estado: "texto", alternativas } : { estado: "no_entendio" });
    };
    r.onnomatch = () => entregar({ estado: "no_entendio" });
    r.onerror = (e) => {
      const estado = { "no-speech": "silencio", "aborted": "silencio", "network": "sin_internet",
        "not-allowed": "sin_microfono", "service-not-allowed": "sin_microfono", "audio-capture": "sin_microfono" }[e.error] || "no_entendio";
      entregar({ estado, error: e.error });
    };
    r.onend = () => entregar({ estado: "silencio" });   // terminó sin decir nada
    this._reconocedor = r;
    this.escuchando = true;
    try {
      r.start();
    } catch (error) {
      entregar({ estado: "sin_microfono", error: String(error) });
    }
    this._temporizador = setTimeout(() => { try { r.stop(); } catch (e) { /* ya estaba detenido */ } }, ESPERA_MAXIMA);
    return true;
  },

  /** Devuelve el resultado una sola vez, o null si todavía no hay. No bloquea. */
  resultado() {
    const r = this._resultado;
    this._resultado = null;
    return r;
  },

  /** Descarta lo que se esté escuchando (por ejemplo, si el niño toca una imagen con el dedo). */
  detener() {
    const r = this._reconocedor;
    this._reconocedor = null;
    this._resultado = null;
    this.escuchando = false;
    clearTimeout(this._temporizador);
    if (r) { try { r.abort(); } catch (e) { /* nada que detener */ } }
  },
};
