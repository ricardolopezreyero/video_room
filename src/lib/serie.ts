// RLR · Los doce correos de veme.la. El 1 sale en cuanto la persona entra; los
// otros once, uno al día, a las 3:33 pm de Ciudad de México, caiga el día que
// caiga. Cada uno trae una sola idea para ganar más con la sala y un diseño de
// la persona (lib/kit.ts) con su link y su QR, listo para publicar.
//
// Los escribe la empresa: CapitalTorreon, que creó veme.la, con la firma de
// Ricardo López Reyero. Las cuentas son aritmética («10 personas a $50»), nunca
// una promesa de ganancia, y cada una lo dice.
import { primerNombre } from "./nombre";
import type { Env } from "../env";
import { quiereDeFila } from "./correos";
import { escapeHtml as e, fmtMXN, sendEmail, sePuedeEnviar, type Mail } from "./email";
import { PIEZAS } from "./kit";
import { entrySplit, MEMBERSHIP_OPTIONS_CENTS, membershipSplit, PRICE_OPTIONS_CENTS } from "./pricing";
import { signUnsubscribeToken } from "./unsubscribe";

export const TOTAL = 12;
/** En el token de baja, en lugar de una sala: «deja de mandarme la serie». */
export const BAJA_SERIE = "serie";
const DIA = 86400;
const VENTANA = 1800; // lo que tarda en volver a correr el cron

/** Las 3:33 pm (Ciudad de México, UTC−6 fijo) del día siguiente a `t`. */
export function manana333(t: number): number {
  const dia = Math.floor((t - 6 * 3600) / DIA) + 1;
  return dia * DIA + (6 + 15) * 3600 + 33 * 60;
}

export interface Para {
  appUrl: string;
  nombre: string;
  slug: string;
  precioCents: number;
  bajaUrl: string;
}
interface Bloque { titulo: string; items?: { t: string; d: string; chip?: string }[]; cuenta?: [string, string][]; nota?: string }
interface Correo {
  asunto: string;
  adelanto: string;
  titulo: string;
  parrafos: string[];
  bloques: Bloque[];
  tarea: string;
  boton: [string, string];
  manana: string;
}

const mxn = (c: number) => `${fmtMXN(c)} MXN`;
/** Lo que le queda a la persona de `n` entradas a este precio. */
const queda = (n: number, precio: number) => mxn(entrySplit(precio).creator * n);
const quedaMes = (n: number, precio: number) => mxn(membershipSplit(precio).creator * n);
const EJEMPLO = "Son ejemplos: lo que ganes depende de cuánta gente invites. De cada 5 pesos de la entrada, 4 son tuyos.";

/** El contenido de los doce. `n` = primer nombre, puede venir vacío. */
export function contenido(o: Para): Correo[] {
  const n = primerNombre(o.nombre);
  const hola = (con: string, sin: string) => (n ? `${n}, ${con}` : sin);
  const sala = `${o.appUrl}/${o.slug}`, link = `veme.la/${o.slug}`, app = (r: string) => `${o.appUrl}/app/${r}`;
  const [p20, p50, p100, p200, p500] = PRICE_OPTIONS_CENTS;
  const m99 = MEMBERSHIP_OPTIONS_CENTS[0], m299 = MEMBERSHIP_OPTIONS_CENTS[2], m999 = MEMBERSHIP_OPTIONS_CENTS[MEMBERSHIP_OPTIONS_CENTS.length - 1];
  return [
    {
      asunto: hola("tu link ya puede cobrar", "Tu link ya puede cobrar"),
      adelanto: "Publícalo donde ya está tu gente. Aquí va tu primer diseño, con tu link y tu QR.",
      titulo: "Publica tu link. Cobra tu hora.",
      parrafos: [
        hola(`tu sala ya existe. Vive en ${link} y es tuya: quien abre ese link te ve en vivo y te paga por entrar.`, `Tu sala ya existe. Vive en ${link} y es tuya: quien abre ese link te ve en vivo y te paga por entrar.`),
        "Ponlo en tu historia, en tu estado de WhatsApp o en la descripción de tu perfil. La puerta cobra por ti: no mandas números de cuenta, no persigues depósitos y no llevas lista de quién ya pagó.",
        "veme.la lo creó CapitalTorreon para que una persona gane más dinero con lo que ya sabe hacer. Detrás de tu sala hay una empresa que la cuida y la mejora.",
        "Son 12 correos y este es el 1. Desde mañana te llega uno al día, a las 3:33 pm. Léelos todos, te conviene: cada uno trae una forma de ganar con tu sala y un diseño tuyo listo para publicar.",
      ],
      bloques: [{ titulo: "Haz la cuenta: una hora en vivo", cuenta: [[`10 personas a ${mxn(p50)}`, queda(10, p50)], [`30 personas a ${mxn(p50)}`, queda(30, p50)], [`30 personas a ${mxn(p100)}`, queda(30, p100)]], nota: EJEMPLO }],
      tarea: "Publica este diseño en tu historia o en tu estado de WhatsApp. Te toma un minuto.",
      boton: ["Abrir mi sala", sala],
      manana: "se acabó el pretexto.",
    },
    {
      asunto: "Se acabó el pretexto",
      adelanto: "La herramienta ya la tienes. Lo que sigue solo lo puedes poner tú.",
      titulo: "Se acabó el pretexto",
      parrafos: [
        hola("durante años hubo una buena razón para no cobrar por estar en vivo: no había con qué. Hacía falta una plataforma, una forma de cobrar y alguien que supiera conectarlo todo.", "Durante años hubo una buena razón para no cobrar por estar en vivo: no había con qué. Hacía falta una plataforma, una forma de cobrar y alguien que supiera conectarlo todo."),
        "Esa razón ya no existe. En tu teléfono tienes un servicio premium que transmite, cobra en la puerta y te entrega cada peso con su recibo. Abrirlo no te costó nada.",
        "Desde hoy, lo que ganes depende de cuatro cosas que nadie puede poner por ti.",
      ],
      bloques: [
        { titulo: "Lo que ahora sí cuenta", items: [
          { t: "Constancia", d: "Salir el mismo día y a la misma hora, aunque la primera vez entren tres personas." },
          { t: "Intensidad", d: "Publicar tu link todos los días. Mientras más gente lo ve, más gente entra." },
          { t: "Deseo", d: "Saber para qué quieres ese dinero. Ponle nombre y ponle cantidad." },
          { t: "Ambición", d: "Subir tu precio cuando tu sala se llena, y volver a llenarla." },
        ] },
        { titulo: `La misma hora, con más intensidad`, cuenta: [["Una vez al mes", queda(20, p50)], ["Una vez por semana", queda(80, p50)], ["Tres veces por semana", queda(240, p50)]], nota: `Al mes, con 20 personas a ${mxn(p50)} cada vez. Es un ejemplo: tu resultado depende de cuánta gente invites.` },
      ],
      tarea: "Elige un día y una hora de esta semana. Escríbelos sobre este diseño y publícalo hoy.",
      boton: ["Abrir mi sala", sala],
      manana: "ocho formas de ganar con la misma sala.",
    },
    {
      asunto: "Ocho formas de ganar con tu sala",
      adelanto: "Vender, dar clases, dar sesiones, hacer prácticas y cuatro más.",
      titulo: "Ocho formas de ganar con tu sala",
      parrafos: ["La sala es la misma para todos. Lo que pasa adentro lo decides tú. Aquí van ocho formas de usarla, con un precio para empezar en cada una."],
      bloques: [{ titulo: "Elige la tuya", items: [
        { t: "Vende en vivo", d: "Enseñas la pieza, contestas dudas y te mandan el dinero ahí mismo.", chip: `Entrada ${mxn(p20)}` },
        { t: "Da clases", d: "Guitarra, inglés, Excel, repostería: lo que dominas, con preguntas al momento.", chip: `Entrada ${mxn(p50)}` },
        { t: "Da sesiones", d: "Asesoría o mentoría uno a uno, con sala de espera.", chip: `Entrada ${mxn(p500)}` },
        { t: "Haz prácticas", d: "Conversación en inglés, simulacro de entrevista, ensayo de una presentación.", chip: `Entrada ${mxn(p100)}` },
        { t: "Resuelve casos", d: "Impuestos, trámites, tareas: cada quien llega con su duda y se va con respuesta.", chip: `Entrada ${mxn(p100)}` },
        { t: "Da un concierto íntimo", d: "Tus canciones, sus peticiones y lo que te quieran mandar.", chip: `Entrada ${mxn(p50)}` },
        { t: "Cuenta historias", d: "La tuya, las de tu pueblo, cuentos para dormir o relatos de terror a medianoche.", chip: `Entrada ${mxn(p20)}` },
        { t: "Reúne a tu comunidad", d: "Club de lectura, tu generación, tus clientes: el mismo grupo cada semana.", chip: `Membresía ${mxn(m99)} al mes` },
      ] }],
      tarea: "Pregúntale a tu gente qué quiere ver. Publica este diseño y arma lo que más te pidan.",
      boton: ["Ver cada caso, paso a paso", app("materiales#casos")],
      manana: "los cinco lugares donde va tu link.",
    },
    {
      asunto: "Los cinco lugares donde va tu link",
      adelanto: "La gente que te pagaría por una hora ya te conoce. Falta que sepa que tienes sala.",
      titulo: "Ponlo donde ya está tu gente",
      parrafos: [
        hola("la gente que te pagaría por una hora ya te conoce. Te sigue, te escribe, te compra, te saluda en la calle. Solo le falta saber que tienes una sala.", "La gente que te pagaría por una hora ya te conoce. Te sigue, te escribe, te compra, te saluda en la calle. Solo le falta saber que tienes una sala."),
        `Tu link es ${link}. No caduca, así que lo puedes imprimir. Y si un día le cambias el nombre a tu sala, el de antes sigue llegando a ti.`,
      ],
      bloques: [{ titulo: "Cinco lugares, en este orden", items: [
        { t: "Tu perfil", d: "En la descripción de Instagram, TikTok, Facebook y YouTube. Se hace una sola vez." },
        { t: "Tu estado de WhatsApp", d: "Todos los días. Ahí te ve quien ya tiene tu número." },
        { t: "Tus grupos", d: "Manda el día, la hora y el link a los grupos donde ya te conocen." },
        { t: "Tu mostrador", d: "Imprime tu código QR para tu taller, tu consultorio o tu puesto." },
        { t: "Tu firma", d: "En tu correo y en tu tarjeta, debajo de tu nombre." },
      ], nota: "En Estadísticas ves de dónde llegó cada persona, para que insistas donde sí funciona." }],
      tarea: "Pon tu link en la descripción de tu perfil y publica este diseño para que lo guarden.",
      boton: ["Ver mis 12 diseños y mi QR", `${o.appUrl}/kit/${o.slug}`],
      manana: "cómo vender en vivo.",
    },
    {
      asunto: "Vende en vivo",
      adelanto: "Enseñas, contestas y te pagan sin salir de la sala.",
      titulo: "Enséñalo, contesta y véndelo",
      parrafos: [
        "Una foto no contesta preguntas. En vivo le das la vuelta a la pieza, te la pruebas, la prendes, dices cuánto mide y le respondes a quien todavía lo está pensando.",
        "Sirve para ropa, plantas, postres, arte, antigüedades, herramienta: todo lo que se vende mejor cuando se ve de cerca.",
      ],
      bloques: [
        { titulo: "Cómo se hace", items: [
          { t: `Pon la entrada en ${mxn(p20)}`, d: "Entra quien de verdad quiere comprar." },
          { t: "Enseña una pieza a la vez", d: "Di su precio en voz alta y fija en pantalla el comentario de quien la aparta." },
          { t: "Recibe el pago ahí mismo", d: "Te mandan el dinero desde la sala, con su mensaje. Te llega completo, sin comisión nuestra." },
          { t: "Acuerda la entrega", d: "La entrega la acuerdas tú con quien compra, antes de cerrar." },
        ] },
        { titulo: "Haz la cuenta: una venta en vivo", cuenta: [[`15 entradas de ${mxn(p20)}`, queda(15, p20)], [`6 piezas de ${mxn(35000)}`, mxn(6 * 35000)], ["En total", mxn(entrySplit(p20).creator * 15 + 6 * 35000)]], nota: "Es un ejemplo. De la entrada te quedas 4 de cada 5 pesos; lo que te mandan adentro te llega completo." },
      ],
      tarea: "Escoge cinco cosas para enseñar y anuncia tu venta con este diseño.",
      boton: ["Abrir mi sala", sala],
      manana: "tu clase, sin rentar salón.",
    },
    {
      asunto: "Tu clase, sin rentar salón",
      adelanto: "Lo que a ti te sale fácil, alguien lo está buscando.",
      titulo: "Da tu clase en vivo",
      parrafos: [
        hola("lo que a ti te sale fácil, a alguien más le está costando trabajo hoy. Eso es una clase, y se cobra.", "Lo que a ti te sale fácil, a alguien más le está costando trabajo hoy. Eso es una clase, y se cobra."),
        "No necesitas salón, ni sillas, ni temario de seis meses. Necesitas un tema, una hora y gente con ganas de preguntar.",
      ],
      bloques: [
        { titulo: "Lo que tienes para dar clase", items: [
          { t: "Tu cámara o tu pantalla", d: "Enseñas con las manos o compartes lo que ves, y cambias de una a otra sin cortar." },
          { t: "La mano levantada", d: "Le das la palabra a quien la pide, con su voz o con voz y cámara." },
          { t: "Tu grupo fijo", d: `Con la membresía, tu alumno entra todas las veces que quiera durante 30 días. Tú pones el precio, de ${mxn(m99)} a ${mxn(m999)}.` },
        ] },
        { titulo: "Haz la cuenta: un mes de clases", cuenta: [[`12 alumnos con membresía de ${mxn(m299)}`, quedaMes(12, m299)], [`25 alumnos con membresía de ${mxn(m299)}`, quedaMes(25, m299)], [`4 clases con 25 alumnos a ${mxn(p50)}`, queda(100, p50)]], nota: EJEMPLO.replace("de la entrada", "de la entrada y de la membresía") },
      ],
      tarea: "Escribe en una línea de qué va tu primera clase y publícala con este diseño.",
      boton: ["Prender mi membresía", app("monedero")],
      manana: "sesiones uno a uno.",
    },
    {
      asunto: "Una hora contigo, uno a uno",
      adelanto: "Sala de espera, precio más alto y nada se graba.",
      titulo: "Sesiones uno a uno",
      parrafos: [
        "Hay quien no busca una clase. Quiere que veas su caso, con calma y sin que nadie más escuche.",
        "Una asesoría, una mentoría, la revisión de un proyecto, una segunda opinión. Es tu hora completa para una sola persona, y vale más.",
      ],
      bloques: [
        { titulo: "Cómo se arma", items: [
          { t: `Sube tu precio a ${mxn(p500)}`, d: "Lo cambias en tu monedero cuando quieras." },
          { t: "Prende la sala de espera", d: "Ves quién toca la puerta y decides quién pasa." },
          { t: "Dale la palabra", d: "Con voz y cámara, platican de frente." },
          { t: "Habla con confianza", d: "Nada se graba. Video, audio y chat se borran al cerrar." },
        ] },
        { titulo: `Haz la cuenta: sesiones de ${mxn(p500)}`, cuenta: [["Una sesión", queda(1, p500)], ["4 sesiones", queda(4, p500)], ["16 sesiones", queda(16, p500)]], nota: EJEMPLO },
      ],
      tarea: "Piensa en tres personas que ya te han pedido ayuda. Mándales este diseño, una por una.",
      boton: ["Poner mi precio", app("monedero")],
      manana: "prácticas en vivo.",
    },
    {
      asunto: "Que practiquen contigo",
      adelanto: "Lo hacen, los corriges en ese momento y lo vuelven a hacer.",
      titulo: "Que practiquen contigo",
      parrafos: [
        "Un video grabado no sabe si te equivocaste. Tú sí. En una práctica, la persona lo intenta frente a ti, la corriges en ese momento y lo vuelve a intentar.",
        "Puedes darle la palabra hasta a cuatro personas a la vez, con su voz o con su cámara, mientras los demás ven y preguntan.",
      ],
      bloques: [
        { titulo: "Prácticas que puedes abrir esta semana", items: [
          { t: "Conversación en inglés", d: "Cuatro hablan, el resto escucha y se turnan." },
          { t: "Simulacro de entrevista de trabajo", d: "Tú preguntas, la persona contesta y le dices qué mejorar." },
          { t: "Ensayo con público", d: "Una presentación, un examen profesional o una rutina de comedia, antes del día bueno." },
          { t: "Cocinar al mismo tiempo", d: "Mandas la lista un día antes y todos terminan con el plato hecho." },
          { t: "Revisión de trabajos", d: "Desde su computadora comparten pantalla y corriges ahí mismo su hoja de cálculo, su diseño o su texto." },
        ] },
        { titulo: "Haz la cuenta: un grupo de ocho", cuenta: [[`8 personas a ${mxn(p100)}`, queda(8, p100)], ["Una vez por semana, 4 semanas", queda(32, p100)], ["Dos veces por semana, 4 semanas", queda(64, p100)]], nota: EJEMPLO },
      ],
      tarea: "Arma tu primer grupo de ocho. Anúncialo con este diseño.",
      boton: ["Abrir mi sala", sala],
      manana: "lo que venimos a hacer aquí: dar.",
    },
    {
      asunto: "Venimos a dar",
      adelanto: "Dar no es regalar tu trabajo. Es ponerlo al servicio de alguien.",
      titulo: "Venimos a la vida a dar",
      parrafos: [
        hola("ya vimos cómo se vende, cómo se enseña y cómo se cobra. Hoy va lo más importante: venimos a la vida a dar.", "Ya vimos cómo se vende, cómo se enseña y cómo se cobra. Hoy va lo más importante: venimos a la vida a dar."),
        "Das cuando cuentas una historia, cuando enseñas lo que sabes, cuando haces reír a alguien que tuvo un mal día. Das tu tiempo, que es lo único que no se recupera.",
        "Dar no es regalar tu trabajo. Es ponerlo al servicio de alguien. Cuando de verdad le sirves a una persona, regresa, y casi siempre trae a otra.",
      ],
      bloques: [{ titulo: "Para dar mejor cada vez", items: [
        { t: "Contesta por su nombre", d: "Fija su comentario en pantalla mientras le respondes." },
        { t: "Mira en qué minuto se van", d: "Tus estadísticas te lo dicen. Ahí cambias de ritmo: una pregunta, una demostración, una historia." },
        { t: "Cierra con algo que se lleven", d: "Un paso para hacer hoy. Quien lo hace, vuelve la siguiente semana." },
      ] }],
      tarea: "Piensa en una sola cosa que sabes y que a alguien le cambiaría el día. Esa es tu próxima sala.",
      boton: ["Ver mis estadísticas", app("estadisticas")],
      manana: "la otra mitad: recibir.",
    },
    {
      asunto: "Aprende a recibir",
      adelanto: "Tu precio también es una forma de recibir.",
      titulo: "Ahora, aprende a recibir",
      parrafos: [
        "Recibir cuesta. Casi todos cargamos con esa voz que dice que no es para tanto, que alguien más lo haría mejor, que cobrar por lo tuyo es abusar.",
        hola("vales más de lo que esa voz te dice. Lo que haces es original, único e irrepetible.", "Vales más de lo que esa voz te dice. Lo que haces es original, único e irrepetible."),
        "Cuando alguien paga por tu hora, te está diciendo que le sirvió lo que diste. Recibirlo es correcto. Es la otra mitad de dar.",
      ],
      bloques: [{ titulo: "La misma hora, con las mismas 20 personas", cuenta: [p20, p50, p100, p200, p500].map((p) => [`A ${mxn(p)}${p === o.precioCents ? " (tu precio de hoy)" : ""}`, queda(20, p)] as [string, string]), nota: "Es lo que te queda a ti con cada precio, si entran las 20. Subirlo es una decisión tuya, y se cambia con un toque." }],
      tarea: "Sube tu precio un escalón y sostenlo cuatro transmisiones. Este diseño siempre sale con el precio que tengas.",
      boton: ["Cambiar mi precio", app("monedero")],
      manana: "un plan de cuatro semanas.",
    },
    {
      asunto: "Mismo día, misma hora",
      adelanto: "Un plan de cuatro semanas para que tu gente se acostumbre a verte.",
      titulo: "Mismo día, misma hora",
      parrafos: [
        "La primera vez van a entrar pocos. La segunda, algunos más. La gente necesita saber cuándo encontrarte, y eso solo se logra repitiendo.",
        "Escoge un día y una hora, y cúmplelos cuatro semanas seguidas. Aquí va el plan.",
      ],
      bloques: [
        { titulo: "Tu plan de cuatro semanas", items: [
          { t: "Semana 1: sal", d: "Una transmisión, aunque entren tres personas. Un diseño publicado cada día." },
          { t: "Semana 2: repite", d: "Mismo día, misma hora. Invita por su nombre a quienes entraron la primera vez." },
          { t: "Semana 3: aprieta", d: "Dos transmisiones. Usa «Avisar que empiezo»: le llega a todos los que tocaron «Avísame»." },
          { t: "Semana 4: sube", d: "Un escalón más de precio, o prende la membresía para quien ya viene siempre." },
        ], nota: "Los viernes a las 3:33 pm te llega el corte de tu semana, si hubo movimiento." },
      ],
      tarea: "Aparta en tu calendario tus próximas cuatro transmisiones. Después publica este diseño.",
      boton: ["Abrir mi sala", sala],
      manana: "el último de los doce.",
    },
    {
      asunto: "Ya tienes todo. Ahora, con más intensidad",
      adelanto: "El último de los doce: seis pasos para no dejarlo en buena intención.",
      titulo: "Ya tienes todo. Ahora, con más intensidad.",
      parrafos: [
        hola("este es el último de los doce. Gracias por leerlos.", "Este es el último de los doce. Gracias por leerlos."),
        "Ya sabes vender en vivo, dar tu clase, abrir sesiones y armar prácticas. Tienes tu link, tu código QR y doce diseños con tu nombre. La herramienta está completa.",
        "Lo que sigue es tuyo: la constancia, la intensidad, el deseo y la ambición. Si le pones más, tienes más oportunidades de ganar más.",
      ],
      bloques: [{ titulo: "Tus seis pasos", items: [
        { t: "Tu link está en tu perfil", d: "En cada red donde te siguen." },
        { t: "Tu precio lo decidiste tú", d: "Hoy cobras " + mxn(o.precioCents) + " la hora." },
        { t: "Tu día y tu hora ya son fijos", d: "Y tu gente los conoce." },
        { t: "Publicas un diseño al día", d: "Cuando se acaben los doce, en Materiales hay más de cien, muchos en video." },
        { t: "Tu grupo fijo tiene membresía", d: "Para que entren todo el mes." },
        { t: "Tu banco está conectado", d: "Retiras cuando quieras, sin comisión nuestra, y cada peso trae su recibo." },
      ] }],
      tarea: "Sal en vivo esta semana. Este diseño es para el día en que abras.",
      boton: ["Abrir mi sala", sala],
      manana: "",
    },
  ];
}

// ── El correo ────────────────────────────────────────────────────────────
// Tablas y estilos en línea: es lo único que pintan igual Gmail, Outlook y
// Apple Mail. La cabecera negra es texto, así que se ve aunque el correo
// bloquee las imágenes.
const LETRA = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const TINTA = "#0a0a0a", GRIS = "#55555a", LINEA = "#e6e6e3", ROJO = "#ff3b3b";

function bloqueHtml(b: Bloque): string {
  const filas = b.cuenta
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f6f4; border-radius:16px;">${b.cuenta.map(([a, c], i) => `<tr><td style="padding:15px 8px 15px 20px; font-size:15px; line-height:1.4; color:${GRIS}; ${i ? `border-top:1px solid ${LINEA};` : ""}">${e(a)}</td><td align="right" style="padding:15px 20px 15px 8px; font-size:19px; font-weight:800; letter-spacing:-.3px; color:${TINTA}; white-space:nowrap; ${i ? `border-top:1px solid ${LINEA};` : ""}">${e(c)}</td></tr>`).join("")}</table>`
    : `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${(b.items ?? []).map((it, i) => `<tr><td width="42" valign="top" style="padding:14px 0;"><div style="width:28px; height:28px; border-radius:50%; background:${TINTA}; color:#ffffff; font-size:13px; font-weight:800; line-height:28px; text-align:center;">${i + 1}</div></td><td valign="top" style="padding:14px 0; ${i ? `border-top:1px solid ${LINEA};` : ""}"><div style="font-size:16.5px; font-weight:800; line-height:1.35; letter-spacing:-.2px; color:${TINTA};">${e(it.t)}</div><div style="margin-top:3px; font-size:15px; line-height:1.55; color:${GRIS};">${e(it.d)}</div>${it.chip ? `<div style="display:inline-block; margin-top:8px; padding:4px 11px; border-radius:20px; background:#f0f0ed; font-size:12px; font-weight:700; color:${TINTA};">${e(it.chip)}</div>` : ""}</td></tr>`).join("")}</table>`;
  return `<h2 style="margin:0 0 12px; font-size:19px; line-height:1.3; font-weight:800; letter-spacing:-.3px; color:${TINTA};">${e(b.titulo)}</h2>${filas}${b.nota ? `<p style="margin:10px 0 0; font-size:12.5px; line-height:1.55; color:#76767a;">${e(b.nota)}</p>` : ""}<div style="height:34px; line-height:34px;">&nbsp;</div>`;
}

export function correoDeSerie(numero: number, o: Para): Mail {
  const c = contenido(o)[numero - 1], pieza = PIEZAS[numero - 1];
  const kit = `${o.appUrl}/kit/${o.slug}`, disenio = `${kit}#d${numero}`, dd = String(numero).padStart(2, "0");
  const texto = pieza.texto.replace("{precio}", mxn(o.precioCents)).replace("{link}", `veme.la/${o.slug}`);
  const progreso = Array.from({ length: TOTAL }, (_, i) => `<td style="padding-right:${i < TOTAL - 1 ? 4 : 0}px;"><div style="height:4px; line-height:4px; font-size:0; border-radius:2px; background:${i < numero ? ROJO : "#3a3a3a"};">&nbsp;</div></td>`).join("");
  const html = `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${e(c.titulo)}</title>
<style>@media (max-width:520px){.lado{padding-left:22px !important;padding-right:22px !important}.tit{font-size:32px !important}}</style>
</head>
<body style="margin:0; padding:0; background:#ececea; font-family:${LETRA}; -webkit-font-smoothing:antialiased;">
<div style="display:none; max-height:0; overflow:hidden; opacity:0;">${e(c.adelanto)}${"&nbsp;&zwnj;".repeat(40)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ececea;"><tr><td align="center" style="padding:24px 10px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px; background:#ffffff; border-radius:22px; overflow:hidden;">
<tr><td class="lado" style="background:${TINTA}; padding:26px 36px 36px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
    <td style="font-size:18px; font-weight:800; letter-spacing:-.3px;"><a href="${e(o.appUrl)}" style="color:#ffffff; text-decoration:none;"><span style="display:inline-block; width:10px; height:10px; border-radius:50%; background:${ROJO}; box-shadow:0 0 0 3px rgba(255,59,59,.45),0 0 0 6px rgba(255,59,59,.18); margin:0 12px 1px 6px; vertical-align:middle;"></span>veme.la</a></td>
    <td align="right" style="font-size:13px; font-weight:700; color:#b4b4b4;">Correo ${numero} de ${TOTAL}</td>
  </tr></table>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0 34px; table-layout:fixed;"><tr>${progreso}</tr></table>
  <h1 class="tit" style="margin:0; font-size:40px; line-height:1.06; font-weight:800; letter-spacing:-1.4px; color:#ffffff;">${e(c.titulo)}</h1>
</td></tr>
<tr><td class="lado" style="padding:32px 36px 4px;">
  ${c.parrafos.map((p) => `<p style="margin:0 0 18px; font-size:16.5px; line-height:1.62; color:#2b2b2e;">${e(p)}</p>`).join("")}
  <div style="height:14px; line-height:14px;">&nbsp;</div>
  ${c.bloques.map(bloqueHtml).join("")}
</td></tr>
<tr><td class="lado" style="background:#f6f6f4; padding:32px 36px 36px;">
  <div style="font-size:14px; font-weight:800; color:#d3222a;">Hoy te toca</div>
  <p style="margin:6px 0 20px; font-size:20px; line-height:1.4; font-weight:800; letter-spacing:-.3px; color:${TINTA};">${e(c.tarea)}</p>
  <a href="${e(disenio)}" style="text-decoration:none;"><img src="${e(`${kit}/${dd}-correo.png`)}" width="528" alt="${e(`Tu diseño ${numero}: «${pieza.titulo.join(" ").replace("{precio}", mxn(o.precioCents))}», con tu nombre, tu link veme.la/${o.slug} y tu código QR`)}" style="display:block; width:100%; max-width:528px; height:auto; border:1px solid ${LINEA}; box-sizing:border-box; border-radius:16px; background:#dededb; color:${GRIS}; font-size:14px;"></a>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:18px 0 0;"><tr><td align="center" style="background:${TINTA}; border-radius:14px;"><a href="${e(disenio)}" style="display:block; padding:17px 20px; font-size:16.5px; font-weight:800; color:#ffffff; text-decoration:none;">Descargar o compartir mi diseño</a></td></tr></table>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:10px 0 0;"><tr><td align="center" style="border:2px solid ${TINTA}; border-radius:14px;"><a href="${e(c.boton[1])}" style="display:block; padding:14px 20px; font-size:15.5px; font-weight:800; color:${TINTA}; text-decoration:none;">${e(c.boton[0])}</a></td></tr></table>
  <p style="margin:24px 0 6px; font-size:13px; font-weight:800; color:${TINTA};">Texto para acompañarlo</p>
  <p style="margin:0; padding:15px 18px; background:#ffffff; border:1px solid ${LINEA}; border-radius:12px; font-size:15px; line-height:1.55; color:#2b2b2e;">${e(texto)}</p>
</td></tr>
<tr><td class="lado" style="padding:30px 36px 34px;">
  ${c.manana ? `<p style="margin:0 0 22px; font-size:16px; line-height:1.55; color:#2b2b2e;"><strong>Mañana, a las 3:33 pm:</strong> ${e(c.manana)}</p>` : `<p style="margin:0 0 22px; font-size:16px; line-height:1.55; color:#2b2b2e;">Feliz creación.</p>`}
  <p style="margin:0; font-size:15.5px; line-height:1.5; color:${TINTA};"><strong>Ricardo López Reyero</strong><br><span style="color:${GRIS};">CapitalTorreon, creadores de veme.la</span></p>
</td></tr>
<tr><td class="lado" style="background:${TINTA}; padding:26px 36px;">
  <p style="margin:0 0 10px; font-size:14px; line-height:1.55; color:#ffffff;"><strong>veme.la</strong> es un servicio creado por <a href="https://capitaltorreon.com" style="color:#ffffff; font-weight:700; text-decoration:underline;">CapitalTorreon</a>.</p>
  <p style="margin:0; font-size:12.5px; line-height:1.65; color:#a8a8a8;">Te escribimos porque creaste tu sala en veme.la. Son 12 correos, uno al día, y se acaban. <a href="${e(o.bajaUrl)}" style="color:#d6d6d6; text-decoration:underline;">Ya no recibir esta serie</a> · <a href="${e(`${o.appUrl}/app/monedero#correos`)}" style="color:#d6d6d6; text-decoration:underline;">Elegir qué correos recibo</a></p>
</td></tr>
</table>
</td></tr></table>
</body>
</html>`;
  const t: string[] = [`Correo ${numero} de ${TOTAL}`, "", c.titulo, ""];
  c.parrafos.forEach((p) => t.push(p, ""));
  for (const b of c.bloques) {
    t.push(b.titulo.toUpperCase());
    b.items?.forEach((it, i) => t.push(`${i + 1}. ${it.t}. ${it.d}${it.chip ? ` (${it.chip})` : ""}`));
    b.cuenta?.forEach(([a, x]) => t.push(`${a}: ${x}`));
    if (b.nota) t.push(b.nota);
    t.push("");
  }
  t.push(`HOY TE TOCA: ${c.tarea}`, "", `Tu diseño, para descargar o compartir: ${disenio}`, `Texto para acompañarlo: ${texto}`, `${c.boton[0]}: ${c.boton[1]}`, "");
  t.push(c.manana ? `Mañana, a las 3:33 pm: ${c.manana}` : "Feliz creación.", "", "Ricardo López Reyero", "CapitalTorreon, creadores de veme.la", "", "veme.la es un servicio creado por CapitalTorreon: https://capitaltorreon.com", `Ya no recibir esta serie: ${o.bajaUrl}`);
  return { subject: `${c.asunto} (${numero} de ${TOTAL})`, html, text: t.join("\n") };
}

// ── Mandarlos ────────────────────────────────────────────────────────────
interface Fila { id: string; email: string; name: string; correos: string | null; slug: string | null; price_cents: number | null; serie: number; serie_sigue: number }
type Salida = "mandado" | "apagado" | "fallo";

async function mandar(env: Env, u: Pick<Fila, "id" | "email" | "name" | "correos" | "slug" | "price_cents">, numero: number, cuando?: number): Promise<Salida> {
  if (!u.slug || !quiereDeFila(u.correos, "cartas")) return "apagado";
  const bajaUrl = `${env.APP_URL}/unsubscribe?token=${await signUnsubscribeToken(env.SESSION_SECRET, u.id, BAJA_SERIE)}`;
  const mail = correoDeSerie(numero, { appUrl: env.APP_URL, nombre: u.name, slug: u.slug, precioCents: u.price_cents || 2000, bajaUrl });
  if (!sePuedeEnviar(env.RESEND_API_KEY, u.email)) return "mandado"; // direcciones de prueba: avanza sin mandar
  return (await sendEmail(env.RESEND_API_KEY, { to: u.email, ...mail, unsubscribeUrl: bajaUrl, scheduledAt: cuando, llaveUnica: `serie-${u.id}-${numero}-${Math.floor(Date.now() / 1000 / DIA)}` })) ? "mandado" : "fallo";
}

/** Al entrar: si la persona nunca ha empezado la serie, sale el 1 en este
 *  momento. Llamarla de más no hace nada. Si el correo no sale, queda
 *  apuntado para la siguiente vuelta del cron. Nunca lanza. */
export async function empezarSerie(env: Env, userId: string, ahora = Math.floor(Date.now() / 1000)): Promise<boolean> {
  try {
    const gano = await env.DB.prepare("UPDATE users SET serie = 1, serie_sigue = ? WHERE id = ? AND serie IS NULL").bind(manana333(ahora), userId).run();
    if (!gano.meta.changes) return false;
    const u = await env.DB.prepare("SELECT u.id, u.email, u.name, u.correos, r.slug, r.price_cents FROM users u LEFT JOIN rooms r ON r.owner_id = u.id WHERE u.id = ? LIMIT 1").bind(userId).first<Fila>();
    const salio = u ? await mandar(env, u, 1) : "apagado";
    if (salio === "fallo") await env.DB.prepare("UPDATE users SET serie = 0, serie_sigue = ? WHERE id = ? AND serie = 1").bind(ahora, userId).run();
    return salio === "mandado";
  } catch (err) {
    console.error("serie, correo 1", err);
    return false;
  }
}

/** Cada media hora: manda el siguiente correo a quien le toca. A las 3:30 pm se
 *  programan en Resend para las 3:33 en punto. Nunca salen dos el mismo día:
 *  si el cron estuvo caído, la serie se recorre, no se amontona. Quien la
 *  apagó deja de recibirla y ahí termina. */
export async function programarSerie(env: Env, ahora = Math.floor(Date.now() / 1000)): Promise<{ mandados: number; apagados: number; fallos: number }> {
  const cuenta = { mandados: 0, apagados: 0, fallos: 0 };
  const { results } = await env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.correos, u.serie, u.serie_sigue, r.slug, r.price_cents
       FROM users u LEFT JOIN rooms r ON r.owner_id = u.id
      WHERE u.serie_sigue IS NOT NULL AND u.serie_sigue < ? AND u.serie < ?
      GROUP BY u.id ORDER BY u.serie_sigue LIMIT 400`
  ).bind(ahora + VENTANA, TOTAL).all<Fila>();
  const una = async (u: Fila) => {
    const numero = u.serie + 1, sale = Math.max(ahora, u.serie_sigue);
    // Primero se aparta: dos vueltas del cron a la vez no mandan el mismo dos veces.
    const gano = await env.DB.prepare("UPDATE users SET serie = ?, serie_sigue = ? WHERE id = ? AND serie = ? AND serie_sigue = ?")
      .bind(numero, numero < TOTAL ? manana333(sale) : null, u.id, u.serie, u.serie_sigue).run();
    if (!gano.meta.changes) return;
    const salio = await mandar(env, u, numero, sale > ahora + 60 ? sale : undefined).catch((err) => { console.error("serie", numero, err); return "fallo" as const; });
    if (salio === "mandado") cuenta.mandados++;
    else if (salio === "apagado") {
      cuenta.apagados++;
      await env.DB.prepare("UPDATE users SET serie_sigue = NULL WHERE id = ? AND serie = ?").bind(u.id, numero).run();
    } else {
      // No salió: el mismo correo se intenta mañana a las 3:33.
      cuenta.fallos++;
      await env.DB.prepare("UPDATE users SET serie = ?, serie_sigue = ? WHERE id = ? AND serie = ?").bind(u.serie, manana333(sale), u.id, numero).run();
    }
  };
  // De cinco en cinco: rápido, y sin pasar el límite de Resend (10 por segundo).
  for (let i = 0; i < results.length; i += 5) await Promise.all(results.slice(i, i + 5).map(una));
  return cuenta;
}
