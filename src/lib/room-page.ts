// RLR
import type { Room } from "./db";
import { entrySplit } from "./pricing";
import { etiquetaRobots } from "./visibilidad";
import { estiloTema, type Tema } from "./tema";

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderRoomPage(opts: {
  room: Room;
  ownerAvatar: string | null;
  live: boolean;
  viewerCount: number;
  appUrl: string;
  status?: { rank: { code: string; name: string }; hours: number; relics: { code: string; name: string; icon: string }[] } | null;
  /** Lo que room.js pedía a /api al arrancar (estado, quién soy, oferta):
   *  va dentro del HTML para que la sala sea usable en cuanto se pinta. */
  inicio?: unknown;
  /** Versión desplegada: va como ?v= en scripts y estilos, para que un deploy
   *  nunca mezcle este HTML con un room.js viejo guardado en caché. */
  assetVersion?: string;
  /** La sala abierta dentro de otra (modo llamada): solo el video del otro,
   *  sin chat ni dock, para que quepa en un recuadro o se refleje a la tele. */
  modoLlamada?: boolean;
  /** Cortesía de la casa: la entrada es gratis para quien ve esta página. */
  cortesia?: boolean;
  /** Los colores que escogió el dueño (letra y fondo); null = blanco y negro. */
  tema?: Tema | null;
  /** Tramo de la tarifa (pricing.ts TRAMOS): cuánto de la entrada es del creador. */
  tramo?: number;
  /** A qué buscadores e IA abrió su dueño la sala (lib/visibilidad.ts); vacío = privada. */
  abierta?: string[];
}): string {
  const { room, ownerAvatar, live, viewerCount, appUrl, status, inicio } = opts;
  const v = opts.assetVersion ? `?v=${encodeURIComponent(opts.assetVersion)}` : "";
  // "<" escapado: un título con "</script>" no puede romper la página.
  const inicioJson = inicio ? JSON.stringify(inicio).replace(/</g, "\\u003c") : null;
  // Estatus bajo el nombre: el rango (si ya pasó de "Nuevo") y hasta cinco
  // reliquias. Discreto a propósito — es una firma, no un marcador.
  const statusHtml = status && (status.rank.code !== "nuevo" || status.relics.length)
    ? `<div class="room-status">
        ${status.rank.code !== "nuevo" ? `<span class="status-pill" title="${String(status.hours)} horas en vivo">${escapeHtml(status.rank.name)} · ${String(status.hours)} h en vivo</span>` : ""}
        ${status.relics.slice(0, 5).map((r) => `<span class="relic" title="${escapeHtml(r.name)}">${r.icon}</span>`).join("")}
      </div>`
    : "";
  const safeTitle = escapeHtml(room.title);
  const safeAvatar = ownerAvatar ? escapeHtml(ownerAvatar) : null;
  const ogImage = safeAvatar ?? `${appUrl}/og-default.svg`;
  const title = live ? `🔴 ${safeTitle} — EN VIVO` : `${safeTitle} — abre pronto`;
  const priceCents = opts.cortesia ? 0 : room.price_cents || 2000;
  const price = priceCents ? `$${Math.round(priceCents / 100).toLocaleString("es-MX")}` : "gratis";
  const pesos = (c: number) => `$${(c / 100).toLocaleString("es-MX", { minimumFractionDigits: c % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
  const paraCreador = pesos(entrySplit(priceCents, opts.tramo ?? 0).creator);
  const desc = live
    ? `${viewerCount} persona${viewerCount === 1 ? "" : "s"} adentro · ${priceCents ? `${price} la hora` : "Entrada gratis"} · Nada se graba`
    : `${safeTitle} todavía no transmite. Toca para que te avisemos por correo en cuanto abra.`;
  // Copy para buscadores/redes — distinta del "desc" de arriba (ese es el
  // texto de estado dentro de la propia sala). Aquí buscamos que quien la
  // encuentre en Google entienda de un vistazo que es la sala privada de esta
  // persona y que puede entrar, esté en vivo o no en este momento.
  const seoDesc = live
    ? `${safeTitle} está en vivo ahora mismo en su sala privada de veme.la. ${priceCents ? `Entra por ${price} la hora` : "Entra gratis"} — nada se graba.`
    : `Esta es la sala privada de ${safeTitle} en veme.la. Te avisamos por correo en cuanto empiece a transmitir — entra cuando quieras.`;
  const canonicalUrl = `${appUrl}/${encodeURIComponent(room.slug)}`;
  // El avatar es lo más grande que se pinta al abrir: va con prioridad alta y
  // su origen (normalmente Google) se preconecta desde el <head>.
  const avatarHtml = safeAvatar
    ? `<img src="${safeAvatar}" alt="${safeTitle}" class="room-avatar" fetchpriority="high" decoding="async">`
    : "";
  let avatarPreconnect = "";
  try {
    if (ownerAvatar) {
      const origin = new URL(ownerAvatar).origin;
      if (origin !== appUrl) avatarPreconnect = `\n<link rel="preconnect" href="${escapeHtml(origin)}">`;
    }
  } catch {}

  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<title>${title}</title>
<meta name="description" content="${seoDesc}">
<meta name="robots" content="${etiquetaRobots(opts.abierta ?? [])}">
<link rel="canonical" href="${canonicalUrl}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${seoDesc}">
<meta property="og:image" content="${ogImage}">
<meta property="og:url" content="${canonicalUrl}">
<meta property="og:type" content="website">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${title}">
<meta name="twitter:description" content="${seoDesc}">
<meta name="twitter:image" content="${ogImage}">
<link rel="preload" href="/fonts/plus-jakarta-sans.woff2" as="font" type="font/woff2" crossorigin>${avatarPreconnect}
<link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="icon" href="/icono-32.png" sizes="32x32" type="image/png"><link rel="apple-touch-icon" href="/apple-touch-icon.png?v=2"><link rel="manifest" href="/manifest.webmanifest"><meta name="theme-color" content="${opts.tema?.fondo ?? "#0a0a0a"}"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="veme.la"><meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="stylesheet" href="/style.css${v}">${estiloTema(opts.tema ?? null)}
<script src="/veloz.js${v}"></script>
</head>
<body data-slug="${room.slug}" data-live="${live}"${opts.modoLlamada ? ' class="llamada"' : ""}>
  <div id="app" class="room-app">
    <!-- playsinline: en iPhone, sin esto el video se abre en el reproductor del
         sistema. x-webkit-airplay: deja que Safari ofrezca AirPlay. Sin
         disableRemotePlayback: Chrome puede ofrecer Transmitir. -->
    <video id="player" playsinline webkit-playsinline autoplay muted autopictureinpicture x-webkit-airplay="allow"></video>
    <!-- Video apagado por quien ve: la foto de quien transmite, su onda y un
         botón para volver a prenderlo. -->
    <div id="sin-video" class="sin-video" hidden>
      <div class="sv-foto"><img id="sv-img" alt="" hidden><span id="sv-letra" class="sv-letra" hidden></span></div>
      <canvas id="sv-onda" class="sv-onda" width="240" height="40" aria-hidden="true"></canvas>
      <b id="sv-nombre"></b>
      <span class="sv-sub">Video apagado · sigues escuchando</span>
      <button type="button" id="sv-prender" class="btn-ghost">🎥 Prender el video</button>
    </div>
    <!-- Modo tele: salir con un toque; y si el teléfono está vertical, la pista. -->
    <button id="tv-exit" class="tv-exit" style="display:none" aria-label="Salir del modo tele">✕ Salir de la tele</button>
    <div id="tv-hint" class="tv-hint" style="display:none">📱 Gira tu teléfono: así la tele se llena.</div>
    <!-- La puerta: lo que se ve antes de entrar. Arriba la sala viva pero
         borrosa (miniatura del video que manda el creador, ya difuminada) y
         abajo el chat moviéndose, con la forma de cada mensaje y ninguna
         letra real. Solo aparece con la sala en vivo (body.puerta). -->
    <div id="puerta-vista" class="puerta-vista" aria-hidden="true"><img id="puerta-img" alt=""></div>
    <div id="puerta-chat" class="puerta-chat" aria-hidden="true">
      <div class="puerta-candado">🔒 <span id="puerta-cuenta">Chat en vivo</span> · se abre al entrar</div>
      <div id="puerta-feed" class="puerta-feed"></div>
    </div>
    <div id="overlay" class="overlay">
      ${avatarHtml}
      <h1>${live ? `🔴 ${safeTitle} está EN VIVO` : `${safeTitle} — abre pronto`}</h1>
      ${statusHtml}
      <p id="sub">${desc}</p>
      <div id="connect-spinner" class="connect-spinner" style="display:none"><span></span><span></span><span></span></div>
      <button id="btn-enter" class="btn-primary" style="display:${live ? "block" : "none"}">${priceCents ? `${room.puerta === "espera" ? "Tocar la puerta" : "Entrar"} · ${price} la hora` : "Entrar · gratis"}</button>
      <button id="btn-membership" class="btn-ghost" style="display:none"></button>
      <button id="btn-notify" class="btn-ghost" style="display:${live ? "none" : "block"}">🔔 Avísame cuando abra</button>
      <button id="btn-start" class="btn-primary" style="display:none">🔴 Transmitir en esta sala</button>
      <p class="fineprint">${live
        ? priceCents
          ? `Ingresas con Google en un toque. Tu hora empieza cuando cruzas la puerta y puedes salir y volver sin pagar de nuevo. De tu entrada, <strong>${paraCreador} le llegan a ${safeTitle}</strong> en ese mismo segundo; lo que le mandes adentro le llega completo. Los dos reciben su recibo por correo. ${room.puerta === "espera" ? "Esta sala tiene sala de espera: tocas la puerta y no se te cobra nada hasta que te dejan pasar. " : ""}Quien transmite ve tu nombre, tu correo y cuánto tiempo estuviste.`
          : `Ingresas con Google en un toque y entras sin pagar: esta sala es cortesía de la casa. Puedes salir y volver cuando quieras. Nada se graba.`
        : "Te llega un correo y una notificación en el momento en que entre en vivo."}</p>
      ${room.venta_abierta && room.venta_precio_cents ? `<p class="sala-venta"><a href="/app/monedero?comprar=${encodeURIComponent(room.slug)}#compraventa">Este link acepta ofertas · ${pesos(room.venta_precio_cents)}</a></p>` : ""}
    </div>
    <div id="chat-panel" class="chat-panel" style="display:none">
      <div class="chat-panel-header">
        <canvas id="chat-wave" width="360" height="32" title="Audio en vivo"></canvas>
      </div>
      <div id="pinned-msg" class="pinned-msg" style="display:none">
        <span class="pin-icon" aria-hidden="true">📌</span>
        <img id="pinned-avatar" class="pinned-avatar" style="display:none">
        <span id="pinned-text"></span>
        <button id="btn-unpin" style="display:none" title="Quitar">✕</button>
      </div>
      <!-- Filtros del chat (con conteos), lupa, chat grande y teclas. chat.js
           los enciende; sin JS no estorban. -->
      <div id="chat-chips" class="chat-chips" role="tablist" aria-label="Filtros del chat">
        <button type="button" data-f="todo" class="on" title="Todo el chat">Todo</button>
        <button type="button" data-f="preguntas" title="Solo preguntas">?<i></i></button>
        <button type="button" data-f="dinero" title="Solo dinero">💵<i></i></button>
        <button type="button" data-f="creador" title="Solo quien transmite">🎙</button>
        <button type="button" data-f="mi" title="Lo tuyo y donde te mencionan">@<i></i></button>
        <span class="chip-sep"></span>
        <button type="button" id="chat-lupa" title="Buscar en todo el chat (/)" aria-label="Buscar en el chat">🔍</button>
        <button type="button" id="chat-alto" title="Chat grande (x)" aria-label="Chat grande">⤢</button>
        <button type="button" id="chat-teclas" class="solo-teclado" title="Teclas (?)" aria-label="Atajos de teclado">?</button>
      </div>
      <div id="chat-busca" class="chat-busca" hidden></div>
      <div class="chat-feed-wrap">
        <div id="chat-feed" class="chat-feed" tabindex="0" aria-label="Chat en vivo"></div>
        <!-- Aparece al subir a leer: trae la cuenta de lo que llegó y regresa a lo vivo. -->
        <button type="button" id="chat-vivo" class="chat-vivo" hidden><b>↓</b><span id="chat-vivo-n">En vivo</span></button>
      </div>
      <div class="chat-input-row">
        <input id="chat-input" maxlength="240" placeholder="Escribe un comentario…" autocomplete="off" enterkeyhint="send">
        <button id="btn-chat-send" title="Enviar (Enter)" aria-label="Enviar">➤</button>
      </div>
      <p class="chat-privacy-note">🔒 Nada se graba — se borra al cerrar la sala.</p>
      <p id="teclas-pista" class="teclas-pista" hidden><kbd>c</kbd> escribir · <kbd>/</kbd> buscar · <kbd>End</kbd> en vivo · <kbd>?</kbd> todas las teclas</p>
    </div>
    <!-- Modo llamada: la sala de la otra persona ocupa la pantalla y tu propia
         cámara queda chiquita en una esquina. Dos salas, dos vías. -->
    <div id="call-wrap" class="call-wrap" style="display:none">
      <iframe id="call-frame" class="call-frame" allow="autoplay; fullscreen" title="Sala de la otra persona"></iframe>
      <button id="call-close" class="call-close" aria-label="Terminar llamada" title="Cerrar la sala de la otra persona">✕</button>
    </div>
    <!-- Arriba, para quien ve: de quién es la sala, cuánto lleva en vivo y
         cuántos están. Un toque abre la señal en vivo. -->
    <div id="viewer-presence" class="viewer-presence" style="display:none">
      <span class="vp-punto" aria-hidden="true"></span>
      <span id="vp-titulo" class="vp-titulo"></span>
      <span id="vp-tiempo" class="vp-tiempo"></span>
      <span class="vp-gente" title="Personas en la sala">👁 <span id="presence-count">0</span></span>
      <span id="viewer-quality" class="stream-quality"></span>
    </div>
    <!-- La palabra: fichas de quienes hablan (voz, o voz y cámara) y, para el
         creador, las manos levantadas con el botón de dar la palabra. -->
    <!-- Señal en vivo: se abre tocando la calidad de arriba o con «i». -->
    <div id="senal" class="senal" hidden>
      <div class="senal-cab"><b>📶 Señal en vivo</b><span id="senal-quien"></span><button type="button" id="senal-cerrar" aria-label="Cerrar">✕</button></div>
      <canvas id="senal-graf" class="senal-graf" aria-hidden="true"></canvas>
      <div class="senal-leyenda"><i class="kbs"></i> KB/s <i class="fps"></i> cuadros por segundo</div>
      <div id="senal-datos" class="senal-datos"></div>
    </div>
    <div id="invitados" class="invitados" aria-live="polite"></div>
    <div id="escenario" class="escenario"></div>
    <div id="manos" class="manos"></div>
    <!-- Cuando se corta el internet (el del creador o el propio), esto es lo
         que se ve: quién falta, cuánto llevamos esperando, y que el chat
         sigue vivo. Nunca una pantalla negra sin explicación. -->
    <div id="reconnect-banner" class="reconnect-banner" style="display:none">
      <div class="reconnect-dots"><span></span><span></span><span></span></div>
      <div class="reconnect-text" id="reconnect-text">Reconectando…</div>
      <div class="reconnect-sub" id="reconnect-sub"></div>
    </div>
    <!-- Dock de controles: pensado para el pulgar. Cada botón mide 52px con su
         etiqueta debajo (data-label la pinta el CSS, así room.js puede seguir
         cambiando el emoji con textContent sin borrar la etiqueta). -->
    <div id="controls" class="controls" style="display:none">
      <button id="btn-tip" class="ctrl-btn primary" data-label="Dinero" aria-label="Mandar dinero">💵</button>
      <button id="btn-hand" class="ctrl-btn" data-label="Mano" aria-label="Levantar la mano">🎤</button>
      <button id="btn-chat" class="ctrl-btn" style="display:none" data-label="Chat" aria-label="Comentarios">💬</button>
      <button id="btn-mic" class="ctrl-btn" style="display:none" data-label="Mic" aria-label="Silenciar micrófono">🎙️</button>
      <button id="btn-cam" class="ctrl-btn" style="display:none" data-label="Cámara" aria-label="Apagar cámara">📷</button>
      <button id="btn-flip-cam" class="ctrl-btn" style="display:none" data-label="Girar" aria-label="Cambiar cámara">🔄</button>
      <button id="btn-fx" class="ctrl-btn" style="display:none" data-label="Efectos" aria-label="Efectos de color para tu video">🎨</button>
      <button id="btn-audio" class="ctrl-btn" style="display:none" data-label="Audio" aria-label="Ajuste de audio según el ambiente">🎧</button>
      <select id="cam-select" class="cam-select" style="display:none" aria-label="Cámara"></select>
      <select id="quality-select" class="cam-select" style="display:none" aria-label="Calidad de video">
        <option value="auto">Auto · máxima</option>
        <option value="high">Alta</option>
        <option value="medium">Media</option>
        <option value="low">Baja</option>
        <option value="off">Solo audio</option>
      </select>
      <button id="btn-screen" class="ctrl-btn" style="display:none" data-label="Pantalla" aria-label="Compartir pantalla">🖥️</button>
      <button id="btn-call" class="ctrl-btn" style="display:none" data-label="Llamada" aria-label="Ver la sala de otra persona mientras transmites">📞</button>
      <button id="btn-tv" class="ctrl-btn" data-label="Tele" aria-label="Ver en la tele">📺</button>
      <button id="btn-mas" class="ctrl-btn" style="display:none" data-label="Más" aria-label="Más controles">⋯</button>
    </div>
    <div id="studio-bar" class="studio-bar" style="display:none">
      <span class="live-dot" aria-hidden="true"></span>
      <span id="live-timer">0:00</span>
      <span id="viewer-count" title="Espectadores en este momento">👁 0</span>
      <span id="stream-quality" class="stream-quality" title="Calidad que estás mandando ahora mismo"></span>
      <span id="ticker-text" title="Ganado en esta transmisión">$0</span>
      <span id="conn-quality" class="conn-quality" title="Calidad de tu conexión"></span>
      <button id="btn-mesa" title="Acomodar a todos parejos en la pantalla">⊞ Mesa</button>
      <button id="btn-stop" class="btn-stop-secondary">Terminar</button>
    </div>
    <span id="audio-only-badge" class="audio-only-badge" style="display:none">🎧 Solo audio</span>
    <div id="toast" class="toast"></div>
    <!-- Menú de moderación por comentario (solo creador): un mismo popover
         compartido que room.js posiciona junto al comentario que tocaron. -->
    <div id="comment-actions" class="comment-actions" style="display:none">
      <button id="ca-like" data-action="like">❤️ Like</button>
      <button id="ca-palabra" data-action="palabra">🎤 Dar la palabra</button>
      <button id="ca-mute" data-action="mute">🔇 Silenciar</button>
      <button id="ca-kick" data-action="kick">👢 Expulsar</button>
      <button id="ca-block" class="danger" data-action="block">🚫 Bloquear</button>
    </div>
    <!-- Espectadores conectados ahora mismo, ordenados de mayor a menor
         donador — exclusivo del creador (room.js lo abre al tocar el conteo). -->
    <!-- Teclas: la lista se arma en room.js con lo que cada quien puede hacer. -->
    <div id="teclas-sheet" class="sheet" style="display:none">
      <div class="sheet-inner teclas-inner">
        <h3>⌨️ Teclas</h3>
        <p class="sheet-sub">Funcionan cuando no estás escribiendo. Esc suelta la caja de texto.</p>
        <div id="teclas-lista" class="teclas-lista"></div>
        <button id="teclas-close">Cerrar</button>
      </div>
    </div>
    <div id="viewers-sheet" class="sheet" style="display:none">
      <div class="sheet-inner">
        <h3>👥 Conectados ahora</h3>
        <ul id="viewers-list" class="donor-list"></ul>
        <button id="viewers-close">Cerrar</button>
      </div>
    </div>
  </div>
  ${inicioJson ? `<script>window.__VR_INICIO = ${inicioJson};</script>` : ""}
  <script src="/motor-video.js${v}" defer></script>
  <script src="/motor-audio.js${v}" defer></script>
  <script src="/onda.js${v}" defer></script>
  <script src="/voz-viva.js${v}" defer></script>
  <script src="/motor-sincronia.js${v}" defer></script>
  <script src="/medidor.js${v}" defer></script>
  <script src="/chat.js${v}" defer></script>
  <script src="/room.js${v}" defer></script>
  <!-- Login de la casa, sin widget (la sala tiene su propio dock): solo el API
       para entrar y el puente que convierte el pase en sesión de veme.la. -->
  <script src="/puente-login.js"></script>
  <script src="https://login.capitaltorreon.com/login.js" data-prefs="vr_audio_modo,vr_quality,vr_filtro" defer></script>
</body>
</html>`;
}
