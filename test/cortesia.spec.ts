import { describe, it, expect } from "vitest";
import { esCortesia, entradaGratis } from "../src/lib/cortesia";

describe("cortesía", () => {
  it("toda la gente de SuperLeads entra y transmite gratis por su dominio", () => {
    expect(esCortesia("alguien@superleads.mx")).toBe(true);
    expect(esCortesia("  Nueva.Persona@SuperLeads.MX ")).toBe(true);
    expect(esCortesia("maestro@ingenieriadigital.mx")).toBe(true);
    expect(entradaGratis("creador@gmail.com", "equipo@superleads.mx")).toBe(true);
    expect(entradaGratis("equipo@superleads.mx", "publico@gmail.com")).toBe(true);
  });
  it("no se deja engañar por dominios parecidos", () => {
    for (const e of ["x@superleads.mx.com", "x@notsuperleads.mx", "x@sub.superleads.mx", "superleads.mx@gmail.com", "x@superleads.com"]) expect(esCortesia(e)).toBe(false);
    expect(esCortesia(null)).toBe(false);
    expect(entradaGratis("a@gmail.com", "b@hotmail.com")).toBe(false);
  });
  it("las cuentas sueltas salen del secreto CORTESIA_EMAILS, no del código", () => {
    expect(esCortesia("cortesia@example.com")).toBe(true);
    expect(esCortesia(" Cortesia@Example.com ")).toBe(true);
    expect(esCortesia("otra@example.com")).toBe(false);
  });
});
