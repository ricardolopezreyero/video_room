-- RLR · Toda sala nace privada. abierta_a = lista (JSON) de buscadores e IA
-- a los que su dueño la abrió (lib/visibilidad.ts AGENTES). NULL = privada:
-- nadie la indexa, nadie la lee, nadie la sugiere. Las que ya existían
-- también quedan privadas: abrirla es decisión de cada quien.
ALTER TABLE rooms ADD COLUMN abierta_a TEXT;
