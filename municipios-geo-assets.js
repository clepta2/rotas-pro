/**
 * municípios-geo-assets.js
 * Reexporta municípios_geo.js como string JS servível pelo worker.
 * Evita 404 quando o cliente tenta carregar /municipios_geo.js diretamente.
 */

import { GEO_MUNICIPIOS_IBGE, GEO_MUNICIPIOS_NOME } from './municipios_geo.js';

export const MUNICIPIOS_GEO_JS = `/**
 * Coordenadas (latitude, longitude e DDD) da base embutida de municipios IBGE (5.571 registros no arquivo servido, conferido em 2026-12-15; coordenadas de referencia do municipio)
 * Base embutida no worker, sem chamada externa para esta consulta.
 */
export const GEO_MUNICIPIOS_IBGE = ${JSON.stringify(GEO_MUNICIPIOS_IBGE)};
export const GEO_MUNICIPIOS_NOME = ${JSON.stringify(GEO_MUNICIPIOS_NOME)};
`;
