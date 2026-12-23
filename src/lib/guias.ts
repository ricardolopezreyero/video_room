// RLR · Dos guías para quien acaba de entrar, aparte de las tres cartas:
//  1. «Lo que puedes hacer» (los beneficios: el qué) a las 12 horas del alta.
//  2. «Cómo se hace» (las funciones, paso a paso: el cómo) a las 36 horas.
// Quedan intercaladas con las cartas (0 h, 24 h, 48 h): un correo cada
// 12 horas durante dos días, nunca dos juntos. Las programa el mismo cron de
// cada media hora en Resend para el segundo exacto, así se respeta si la
// persona apagó «Dos guías: qué puedes hacer y cómo» hasta media hora antes.
import type { Env } from "../env";
import { escapeHtml, fmtMXN, renderShell, renderText, sendEmail, type Funcion, type Mail } from "./email";
import { quiereDeFila } from "./correos";
import { MEMBERSHIP_OPTIONS_CENTS, PRICE_OPTIONS_CENTS, entrySplit } from "./pricing";

const HORA = 3600;
const VENTANA = 1800; // lo que tarda en volver a correr el cron
/** Horas desde el alta en que sale cada guía. */
export const HORAS_GUIAS = [12, 36] as const;

const primerNombre = (name: string) => (name || "").trim().split(/\s+/)[0] || "";

interface Para {
  appUrl: string;
  name: string;
  roomUrl: string;
}

function armar(o: Para & { numero: number; subject: string; preheader: string; headline: string; parrafos: string[]; funcionesTitulo: string; funciones: Funcion[]; ctaLabel: string; linkUrl: string; despues?: string; letraChica?: string }): Mail {
  const html = renderShell({
    appUrl: o.appUrl,
    preheader: o.preheader,
    badgeText: `Guía ${o.numero} de 2`,
    avatarUrl: null,
    avatarAlt: "",
    headline: o.headline,
    bodyHtml: o.parrafos.map(escapeHtml).join("<br><br>"),
    funcionesTitulo: o.funcionesTitulo,
    funciones: o.funciones,
    ctaLabel: o.ctaLabel,
    linkUrl: o.linkUrl,
    afterHtml: o.despues ? escapeHtml(o.despues) : undefined,
    fineprint: o.letraChica,
    ajustesUrl: `${o.appUrl}/app/monedero#correos`,
  });
  const text = renderText({
    headline: o.headline,
    lines: [...o.parrafos.flatMap((p) => [p, ""]), o.funcionesTitulo.toUpperCase()],
    funciones: o.funciones,
    ctaLabel: o.ctaLabel,
    linkUrl: o.linkUrl,
    fineprint: [o.despues, o.letraChica].filter(Boolean).join("\n\n") || undefined,
  });
  return { subject: o.subject, html, text };
}

const sinImagen = (titulo: string, texto: string): Funcion => ({ img: "", alt: "", titulo, texto });

/** Guía 1 · a las 12 horas: los beneficios. Qué puede hacer con su sala. */
export function guiaQuePuedes(o: Para): Mail {
  const n = primerNombre(o.name);
  const precio = PRICE_OPTIONS_CENTS[0];
  const tope = PRICE_OPTIONS_CENTS[PRICE_OPTIONS_CENTS.length - 1];
  const mMin = MEMBERSHIP_OPTIONS_CENTS[0];
  const mMax = MEMBERSHIP_OPTIONS_CENTS[MEMBERSHIP_OPTIONS_CENTS.length - 1];
  return armar({
    ...o,
    numero: 1,
    subject: n ? `${n}, esto es lo que puedes hacer con tu sala` : "Lo que puedes hacer con tu sala",
    preheader: "Ocho cosas que ya puedes hacer, todas en una misma sala.",
    headline: "Lo que puedes hacer con veme.la",
    parrafos: [
      `${n ? `${n}, tu` : "Tu"} sala ya existe y es tuya. Esta guía es corta: todo lo que puedes hacer con ella, en una sola lista. La siguiente te dice cómo se hace cada cosa.`,
    ],
    funcionesTitulo: "Ocho cosas que ya puedes hacer",
    funciones: [
      sinImagen("Cobrar por tu tiempo en vivo", `Cada persona paga una hora para estar contigo, de ${fmtMXN(precio)} a ${fmtMXN(tope)}, el precio que tú elijas. De cada 5 pesos, 4 son tuyos al instante.`),
      sinImagen("Recibir dinero directo de tu gente", "Lo que te mandan durante la transmisión te llega completo, sin comisión, con su mensaje en pantalla para todos. Hasta 10 minutos después de terminar todavía te pueden mandar una propina de despedida."),
      sinImagen("Tener gente fija", `Con la membresía, quien quiera entra todas las veces que quiera durante 30 días. Tú pones el precio, de ${fmtMXN(mMin)} a ${fmtMXN(mMax)}, y es opcional.`),
      sinImagen("Llevarlo a tu banco cuando quieras", "Retiras desde $10, sin comisión nuestra, o lo gastas adentro en otras salas. Cada movimiento trae su recibo con folio y hora exacta."),
      sinImagen("Llenar tu sala", "Tu link es tuyo para siempre. Tu gente toca «Avísame» y le avisamos en cuanto entras en vivo. Además tienes más de cien diseños listos con tu nombre, tu link y tu código QR."),
      sinImagen("Convivir de verdad", "Chat, corazones, comentarios fijados mientras respondes en voz. Le das la palabra a quien levante la mano, con su voz o con voz y cámara, y puedes hacer una llamada con la sala de otra persona."),
      sinImagen("Cuidar tu sala", "Nada se graba: video, audio y chat se borran al cerrar. Bloqueas a quien quieras, y cada pase sirve en un solo aparato a la vez."),
      sinImagen("Saber qué funciona", "Tus números te dicen cuánto ganaste, quién llegó, de qué link vino cada entrada y en qué minuto se empieza a ir la gente. Y si hubo movimiento, cada viernes te llega el corte de tu semana."),
    ],
    ctaLabel: "Abrir mi monedero",
    linkUrl: `${o.appUrl}/app/monedero`,
    despues: "Mañana te mando la segunda guía: cómo se hace, paso a paso.",
    letraChica: `Ejemplo: si cobras ${fmtMXN(PRICE_OPTIONS_CENTS[2])} la hora, de cada entrada te quedas con ${fmtMXN(entrySplit(PRICE_OPTIONS_CENTS[2]).creator)}.`,
  });
}

/** Guía 2 · a las 36 horas: las funciones. Cómo se hace, en el orden de una primera transmisión. */
export function guiaComoSeHace(o: Para): Mail {
  const n = primerNombre(o.name);
  const link = o.roomUrl.replace(/^https?:\/\//, "");
  return armar({
    ...o,
    numero: 2,
    subject: "Cómo se hace, paso a paso",
    preheader: "Tu primera transmisión en ocho pasos, de tu link a tu banco.",
    headline: "Tu primera transmisión, paso a paso",
    parrafos: [
      `${n ? `${n}, ayer` : "Ayer"} te conté lo que puedes hacer. Hoy, cómo se hace. Son ocho pasos, en el orden en que los vas a usar la primera vez.`,
    ],
    funcionesTitulo: "De tu link a tu banco",
    funciones: [
      sinImagen("Abre tu monedero", `Ahí está tu link: ${link}. Desde ahí lo copias, sacas tu código QR o le pones un nombre a tu sala.`),
      sinImagen("Elige tu precio", "En «Cuánto cobras» eliges cuánto vale tu hora. Si quieres gente fija, ahí mismo prendes la membresía mensual."),
      sinImagen("Invita", "Toca «Materiales para compartir» y elige una campaña de 15 días: una publicación al día, en orden, para TikTok, Instagram, Facebook, YouTube y WhatsApp. Todos los diseños ya llevan tu link y tu QR."),
      sinImagen("Avisa antes de empezar", "Toca «Avisar que empiezo»: les llega a todas las personas que tocaron «Avísame» en tu sala. Tú eliges cuántos minutos antes."),
      sinImagen("Transmite", "Toca «Transmitir» y da permiso a tu cámara y tu micrófono. En «Más controles» (⋯) está «Tu voz», para que suenes como quieres y se vaya el ruido de fondo. También cambias de cámara o compartes tu pantalla sin cortar."),
      sinImagen("Convive", "Fija un comentario mientras lo respondes. Cuando alguien levante la mano, dale la palabra. Arriba ves cuánta gente hay y cuánto llevas ganado."),
      sinImagen("Termina", "Al cerrar te llega el resumen de la transmisión: cuánto ganaste y cuánta gente hubo. El dinero ya está en tu monedero."),
      sinImagen("Llévalo a tu banco", "Toca «Conectar cuenta bancaria» una sola vez (lo hace Stripe; nosotros nunca vemos tus datos) y después «Retirar a mi banco», desde $10."),
    ],
    ctaLabel: "Abrir mi sala",
    linkUrl: o.roomUrl,
    despues: "¿Te quedó una duda? Las más comunes ya tienen respuesta en las preguntas frecuentes.",
    letraChica: `Preguntas frecuentes: ${o.appUrl}/app/faq`,
  });
}

const GUIAS = [guiaQuePuedes, guiaComoSeHace];

/** Cada media hora: programa en Resend la guía 1 o la 2 de quien le toca en
 *  la próxima media hora, para el segundo exacto (alta + 12 h o + 36 h).
 *  Si a alguien ya se le pasó la hora (cron caído), sale en ese momento. */
export async function programarGuias(env: Env, ahora = Math.floor(Date.now() / 1000)): Promise<{ programadas: number; apagadas: number }> {
  let programadas = 0, apagadas = 0;
  // Quien recibe la 1 en esta vuelta no recibe la 2 en la misma (pasa si el
  // cron estuvo caído mucho tiempo): la 2 le llega, como pronto, en la siguiente.
  const recienLa1 = new Set<string>();
  for (const paso of [0, 1] as const) {
    const espera = HORAS_GUIAS[paso] * HORA;
    const { results } = await env.DB.prepare(
      `SELECT u.id, u.email, u.name, u.created_at, u.correos, r.slug
         FROM users u LEFT JOIN rooms r ON r.owner_id = u.id
        WHERE u.guias = ? AND u.created_at + ? <= ?
        GROUP BY u.id ORDER BY u.created_at LIMIT 200`
    ).bind(paso, espera, ahora + VENTANA).all<{ id: string; email: string; name: string; created_at: number; correos: string | null; slug: string | null }>();
    for (const u of results) {
      if (paso === 1 && recienLa1.has(u.id)) continue;
      // Primero se marca: un correo de más es peor que uno de menos.
      const r = await env.DB.prepare("UPDATE users SET guias = ? WHERE id = ? AND guias = ?").bind(paso + 1, u.id, paso).run();
      if (!r.meta.changes) continue;
      if (paso === 0) recienLa1.add(u.id);
      if (!quiereDeFila(u.correos, "guias")) { apagadas++; continue; }
      const cuando = u.created_at + espera;
      const mail = GUIAS[paso]({ appUrl: env.APP_URL, name: u.name, roomUrl: u.slug ? `${env.APP_URL}/${u.slug}` : `${env.APP_URL}/app/monedero` });
      const ok = await sendEmail(env.RESEND_API_KEY, { to: u.email, ...mail, scheduledAt: cuando > ahora + 60 ? cuando : undefined });
      if (ok) programadas++;
    }
  }
  return { programadas, apagadas };
}
