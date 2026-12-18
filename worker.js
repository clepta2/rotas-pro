/**
 * worker.js
 * Cloudflare Worker Anycast para Rotas & Mapas Pro API
 *
 * Inteligência Geodésica, Roteamento Urbano/Rodoviário, Tracking Ao Vivo (Uber/iFood),
 * Otimizador Multi-Paradas (TSP 2-Opt), Praças de Pedágio ANTT e Renderizador SVG.
 *
 * Sem Google Maps, Mapbox ou OSRM em tempo de execucao; tiles em R2 proprio derivados de OpenStreetMap.
 *
 * @license MIT
 * @see https://github.com/clepta2/rotas-pro
 */

import { STYLES_CSS, HTML_INDEX, CLIENT_JS, ROTAS_MARK_SVG, MAPS_ENGINE_JS } from './site-assets.js';
import { MUNICIPIOS_GEO_JS } from './municipios-geo-assets.js';
import { rotearPorMalhaRealR2, rotearRodoviarioNacionalR2, deg2num } from './astar-routing.js';
import { hqToRoutingTile } from './mvt-decoder.js';
import { GEO_MUNICIPIOS_IBGE, GEO_MUNICIPIOS_NOME } from './municipios_geo.js';
import {
  geocodificarLocal,
  geocodificarReverso,
  calcularDistanciaHaversineKm,
  calcularRotaCompleta,
  otimizarRotaMultiParadas,
  calcularTrackingViagemAoVivo,
  renderizarMapaRotaSvg,
  calcularTelemetriaVelocidade,
  ajustarGpsNaMalhaViaria,
  detectarPontesViadutosNaRota,
  detectarRotatoriasNaRota,
  gerarRotasAlternativas,
  resolverLocalAsync,
  __paraEntradaRota,
  __esc,
  PRACAS_PEDAGIO_BRASIL
} from './rotas-pro.js';
import {
  lerShardSinal,
  elevacaoEm,
  perfilAltimetrico,
  dadosLocais,
  listarPedagiosMapa,
  enriquecerRotaComSinalizacao,
  calcularCicloSemaforico,
  SINAL_SHARD_Z
} from './sinalizacao.js';

let memLojasCache = null;

function gerarTileSinteticoLocal(z, x, y) {
  return { water: [], park: [], building: [], road: [], poi: [], place: [], sintetico: true };
}

async function lerTileR2(env, z, x, y) {
  if (!env || !env.ROTAS_R2) return null;
  try {
    // Grafo leve derivado dos tiles HQ (cobertura ampla) com fallback para tiles legados e HQ gzip
    const rt = await env.ROTAS_R2.get(`rt/${z}/${x}/${y}.json`);
    if (rt) return await rt.json();
    const obj = await env.ROTAS_R2.get(`tiles/${z}/${x}/${y}.json`);
    if (obj) return await obj.json();
    const hqObj = await env.ROTAS_R2.get(`hq/${z}/${x}/${y}.json`);
    if (hqObj) {
      const hq = await new Response(hqObj.body.pipeThrough(new DecompressionStream('gzip'))).json();
      return hqToRoutingTile(hq);
    }
  } catch (error) {
    console.error(`[Rotas R2] Falha ao ler tile ${z}/${x}/${y}:`, error);
    throw error;
  }
  return null;
}

async function lerHqTileR2(env, z, x, y) {
  if (!env || !env.ROTAS_R2) return null;
  try {
    const hqObj = await env.ROTAS_R2.get(`hq/${z}/${x}/${y}.json`);
    if (hqObj) return await new Response(hqObj.body.pipeThrough(new DecompressionStream('gzip'))).json();
  } catch (_) {}
  return null;
}

export async function enriquecerRotaComAStar(rota, env) {
  if (!rota || !rota.valido) return rota;

  const marcarAproximada = (motivo) => {
    const mensagens = {
      MALHA_NAO_CONFIGURADA: 'a malha viária não está configurada neste ambiente',
      OUT_OF_URBAN_RANGE: 'o trajeto está fora do alcance do roteador viário detalhado',
      TOO_MANY_TILES: 'o trajeto cobre uma área maior que o limite do roteador viário detalhado',
      NO_TILES_IN_R2: 'não há tiles de ruas publicados para esta área',
      SPARSE_GRAPH: 'os dados viários disponíveis são insuficientes para conectar a rota',
      NO_SNAP_NODES: 'não foi possível conectar origem e destino às ruas disponíveis',
      PATH_NOT_CONNECTED: 'as ruas publicadas não formam um caminho conectado entre os pontos',
      ERRO_ASTAR: 'ocorreu uma falha ao consultar a malha viária'
    };
    rota.geometriaRota = rota.geometriaRota || { waypoints: [] };
    rota.geometriaRota.tipoRoteamento = 'geodesico_calibrado';
    rota.qualidadeRoteamento = {
      nivel: 'aproximado',
      confiavel: false,
      motivo,
      mensagem: mensagens[motivo] || 'não foi possível confirmar um caminho na malha viária'
    };
    return rota;
  };

  if (!env || !env.ROTAS_R2) return marcarAproximada('MALHA_NAO_CONFIGURADA');

  try {
    let astar = await rotearPorMalhaRealR2(rota.origem, rota.destino, (z, x, y) => lerTileR2(env, z, x, y));
    let tipoRoteamento = 'malha_viaria_real_astar_R2';
    if (!astar || !astar.found || astar.waypoints.length < 3) {
      const hw = await rotearRodoviarioNacionalR2(rota.origem, rota.destino, (z, x, y) => lerHqTileR2(env, z, x, y));
      if (hw && hw.found && hw.waypoints.length >= 3) {
        astar = hw;
        tipoRoteamento = 'malha_rodoviaria_nacional_astar_R2';
      }
    }
    if (astar && astar.found && astar.waypoints.length >= 3) {
      rota.geometriaRota = {
        formato: 'GeoJSON_LineString_Compat',
        tipoRoteamento,
        nodesGrafoAnalisados: astar.nodesGraph,
        totalWaypoints: astar.waypoints.length,
        waypoints: astar.waypoints
      };
      rota.qualidadeRoteamento = {
        nivel: 'malha_real',
        confiavel: true,
        motivo: null,
        mensagem: 'trajeto calculado sobre a malha viária disponível'
      };
      rota.resumoViagem.distanciaViariaKm = astar.distanciaRealKm;
      rota.resumoViagem.distanciaFormatada = `${astar.distanciaRealKm.toFixed(1).replace('.', ',')} km`;
      const alturaV = rota.inteligenciaVeicularPlacasPro?.especificacoesFisicas?.alturaTotalMetros
        || (rota.modalSelecionado === 'caminhao' ? 4.40 : 1.50);
      rota.pontesEViadutos = detectarPontesViadutosNaRota(astar.waypoints, alturaV);
      rota.rotatoriasNaRota = detectarRotatoriasNaRota(astar.waypoints);
      rota.rotasAlternativas = gerarRotasAlternativas(rota.origem, rota.destino, astar.waypoints, rota.modalSelecionado || 'carro', alturaV);
      if (astar.viasAtravessadas && astar.viasAtravessadas.length > 0) {
        rota.viasPrincipaisNaRota = astar.viasAtravessadas;
        // Atualiza os passos turn-by-turn com os nomes reais das ruas atravessadas!
        const passos = rota.passoAPassoTurnByTurn || [];
        if (passos.length >= 3 && astar.viasAtravessadas[0]) {
          passos[1].instrucao = `Acesse ${astar.viasAtravessadas[0]} em direção ao trajeto principal`;
        }
        if (passos.length >= 4 && astar.viasAtravessadas[1]) {
          passos[2].instrucao = `Siga por ${astar.viasAtravessadas.slice(1, 3).join(' → ')}`;
        }
      }
    } else {
      marcarAproximada(astar?.reason || 'NO_TILES_IN_R2');
    }
  } catch (error) {
    console.error('[Rotas A*] Falha ao calcular caminho na malha viária:', error);
    marcarAproximada('ERRO_ASTAR');
  }
  return rota;
}

const CAPITAIS_E_POLOS_BR = [
  { nome: 'São Paulo', lat: -23.5505, lng: -46.6333, cap: true },
  { nome: 'Rio de Janeiro', lat: -22.9068, lng: -43.1729, cap: true },
  { nome: 'Brasília', lat: -15.7942, lng: -47.8825, cap: true },
  { nome: 'Salvador', lat: -12.9714, lng: -38.5014, cap: true },
  { nome: 'Fortaleza', lat: -3.7172, lng: -38.5433, cap: true },
  { nome: 'Belo Horizonte', lat: -19.9167, lng: -43.9345, cap: true },
  { nome: 'Manaus', lat: -3.1190, lng: -60.0217, cap: true },
  { nome: 'Curitiba', lat: -25.4284, lng: -49.2733, cap: true },
  { nome: 'Recife', lat: -8.0476, lng: -34.8770, cap: true },
  { nome: 'Goiânia', lat: -16.6869, lng: -49.2648, cap: true },
  { nome: 'Belém', lat: -1.4558, lng: -48.4902, cap: true },
  { nome: 'Porto Alegre', lat: -30.0346, lng: -51.2177, cap: true },
  { nome: 'Guarulhos', lat: -23.4538, lng: -46.5333, cap: false },
  { nome: 'Campinas', lat: -22.9056, lng: -47.0608, cap: false },
  { nome: 'São Luís', lat: -2.5307, lng: -44.3068, cap: true },
  { nome: 'Maceió', lat: -9.6658, lng: -35.7350, cap: true },
  { nome: 'Natal', lat: -5.7945, lng: -35.2110, cap: true },
  { nome: 'Campo Grande', lat: -20.4697, lng: -54.6201, cap: true },
  { nome: 'Teresina', lat: -5.0892, lng: -42.8016, cap: true },
  { nome: 'João Pessoa', lat: -7.1195, lng: -34.8450, cap: true },
  { nome: 'Aracaju', lat: -10.9472, lng: -37.0731, cap: true },
  { nome: 'Cuiabá', lat: -15.6014, lng: -56.0979, cap: true },
  { nome: 'Florianópolis', lat: -27.5954, lng: -48.5480, cap: true },
  { nome: 'Vitória', lat: -20.3155, lng: -40.3128, cap: true },
  { nome: 'Porto Velho', lat: -8.7612, lng: -63.9004, cap: true },
  { nome: 'Macapá', lat: 0.0349, lng: -51.0694, cap: true },
  { nome: 'Rio Branco', lat: -9.9754, lng: -67.8249, cap: true },
  { nome: 'Boa Vista', lat: 2.8235, lng: -60.6758, cap: true },
  { nome: 'Palmas', lat: -10.1844, lng: -48.3336, cap: true },
  { nome: 'Santos', lat: -23.9678, lng: -46.3322, cap: false },
  { nome: 'Ribeirão Preto', lat: -21.1775, lng: -47.8103, cap: false },
  { nome: 'São José dos Campos', lat: -23.1791, lng: -45.8872, cap: false },
  { nome: 'Sorocaba', lat: -23.5015, lng: -47.4526, cap: false },
  { nome: 'Uberlândia', lat: -18.9186, lng: -48.2772, cap: false },
  { nome: 'Londrina', lat: -23.3045, lng: -51.1696, cap: false },
  { nome: 'Joinville', lat: -26.3045, lng: -48.8487, cap: false },
  { nome: 'Caxias do Sul', lat: -29.1678, lng: -51.1794, cap: false },
  { nome: 'Bauru', lat: -22.3246, lng: -49.0871, cap: false },
  { nome: 'São José do Rio Preto', lat: -20.8113, lng: -49.3758, cap: false },
  { nome: 'Piracicaba', lat: -22.7338, lng: -47.6476, cap: false },
  { nome: 'Jundiaí', lat: -23.1857, lng: -46.8978, cap: false },
  { nome: 'Presidente Prudente', lat: -22.1207, lng: -51.3925, cap: false },
  { nome: 'Marília', lat: -22.2171, lng: -49.9501, cap: false },
  { nome: 'Juiz de Fora', lat: -21.7642, lng: -43.3503, cap: false },
  { nome: 'Montes Claros', lat: -16.7282, lng: -43.8578, cap: false },
  { nome: 'Uberaba', lat: -19.7472, lng: -47.9381, cap: false },
  { nome: 'Governador Valadares', lat: -18.8545, lng: -41.9555, cap: false },
  { nome: 'Campos dos Goytacazes', lat: -21.7622, lng: -41.3181, cap: false },
  { nome: 'Petrópolis', lat: -22.5112, lng: -43.1779, cap: false },
  { nome: 'Feira de Santana', lat: -12.2664, lng: -38.9663, cap: false },
  { nome: 'Vitória da Conquista', lat: -14.8619, lng: -40.8442, cap: false },
  { nome: 'Ilhéus', lat: -14.7935, lng: -39.0464, cap: false },
  { nome: 'Caruaru', lat: -8.2845, lng: -35.9699, cap: false },
  { nome: 'Petrolina', lat: -9.3891, lng: -40.5027, cap: false },
  { nome: 'Campina Grande', lat: -7.2307, lng: -35.8817, cap: false },
  { nome: 'Mossoró', lat: -5.1875, lng: -37.3442, cap: false },
  { nome: 'Juazeiro do Norte', lat: -7.2131, lng: -39.3153, cap: false },
  { nome: 'Imperatriz', lat: -5.5185, lng: -47.4777, cap: false },
  { nome: 'Santarém', lat: -2.4385, lng: -54.6996, cap: false },
  { nome: 'Marabá', lat: -5.3686, lng: -49.1178, cap: false },
  { nome: 'Anápolis', lat: -16.3285, lng: -48.9534, cap: false },
  { nome: 'Rondonópolis', lat: -16.4673, lng: -54.6372, cap: false },
  { nome: 'Sinop', lat: -11.8604, lng: -55.5091, cap: false },
  { nome: 'Dourados', lat: -22.2231, lng: -54.8120, cap: false },
  { nome: 'Maringá', lat: -23.4205, lng: -51.9333, cap: false },
  { nome: 'Cascavel', lat: -24.9578, lng: -53.4595, cap: false },
  { nome: 'Foz do Iguaçu', lat: -25.5163, lng: -54.5854, cap: false },
  { nome: 'Ponta Grossa', lat: -25.0916, lng: -50.1668, cap: false },
  { nome: 'Blumenau', lat: -26.9194, lng: -49.0661, cap: false },
  { nome: 'Chapecó', lat: -27.1004, lng: -52.6152, cap: false },
  { nome: 'Pelotas', lat: -31.7654, lng: -52.3376, cap: false },
  { nome: 'Santa Maria', lat: -29.6842, lng: -53.8069, cap: false },
  { nome: 'Passo Fundo', lat: -28.2628, lng: -52.4067, cap: false }
];

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key',
  'Access-Control-Expose-Headers': 'X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, X-RateLimit-Scope, Retry-After, Allow',
  'Access-Control-Max-Age': '86400',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Rotas-Version': '3.0.0'
};

const PLANOS_CONFIG = {
  free: { nome: 'Free / Sandbox', rpm: 60, cotaDiaria: 1000, prefixo: 'rot_free_' },
  starter: { nome: 'Starter', rpm: 300, cotaDiaria: 25000, prefixo: 'rot_start_' },
  pro: { nome: 'Pro', rpm: 1200, cotaDiaria: 150000, prefixo: 'rot_pro_' },
  business: { nome: 'Business Enterprise', rpm: 3000, cotaDiaria: 1000000, prefixo: 'rot_biz_' },
  master: { nome: 'Master Admin (Bypass)', rpm: 6000, cotaDiaria: Infinity, prefixo: 'rot_master_' }
};

const minuteBuckets = new Map();

// ── Persistência de sessões de viagem no R2 (sobrevive entre isolates) ──
const VIAGEM_R2_PREFIX = 'viagens/';

async function lerViagemR2(env, id) {
  if (!env || !env.ROTAS_R2) return null;
  try {
    const obj = await env.ROTAS_R2.get(`${VIAGEM_R2_PREFIX}${id}.json`);
    if (!obj) return null;
    return await obj.json();
  } catch (_) {
    return null;
  }
}

async function gravarViagemR2(env, id, tripObj) {
  if (!env || !env.ROTAS_R2) return;
  try {
    await env.ROTAS_R2.put(`${VIAGEM_R2_PREFIX}${id}.json`, JSON.stringify(tripObj), {
      httpMetadata: { contentType: 'application/json' }
    });
  } catch (_) {}
}

async function listarViagensR2(env) {
  if (!env || !env.ROTAS_R2) return [];
  try {
    const list = await env.ROTAS_R2.list({ prefix: VIAGEM_R2_PREFIX });
    return list.objects || [];
  } catch (_) {
    return [];
  }
}

function resolverPlano(request) {
  // BU: chave nao e obrigatoria e prefixo nao verificado nao eleva cota.
  const ip = request.headers.get('cf-connecting-ip') || 'anonymous';
  return { plano: 'free', keyId: 'ip_' + ip, config: PLANOS_CONFIG.free };
}

function checkRateLimit(keyId, config) {
  const now = Date.now();
  if (!minuteBuckets.has(keyId) && minuteBuckets.size >= 10000) {
    for (const [k, v] of minuteBuckets) if (now >= v.resetAt) minuteBuckets.delete(k);
    if (minuteBuckets.size >= 20000) keyId = '__overflow';
  }
  let b = minuteBuckets.get(keyId);
  if (!b || now >= b.resetAt) {
    b = { count: 0, resetAt: now + 60000 };
    minuteBuckets.set(keyId, b);
  }
  if (b.count >= config.rpm) {
    return { ok: false, error: 'RATE_LIMIT_EXCEEDED', message: `Limite de ${config.rpm} RPM excedido.`, retryAfterSec: Math.max(1, Math.ceil((b.resetAt - now) / 1000)), limit: config.rpm, remaining: 0, resetAt: b.resetAt };
  }
  b.count++;
  return { ok: true, limit: config.rpm, remaining: Math.max(0, config.rpm - b.count), resetAt: b.resetAt };
}


// --- BU antiabuso preview helpers ---
function __b64urlEnc(str){var b=new TextEncoder().encode(str);var bin="";for(var i=0;i<b.length;i++)bin+=String.fromCharCode(b[i]);return btoa(bin).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");}
function __b64urlDec(v){var t=v.replace(/-/g,"+").replace(/_/g,"/");while(t.length%4)t+="=";var bin=atob(t);var b=new Uint8Array(bin.length);for(var i=0;i<bin.length;i++)b[i]=bin.charCodeAt(i);return new TextDecoder().decode(b);}
function __cacheKey(url){var u=new URL(url.origin+url.pathname);var ks=[...url.searchParams.keys()].filter(function(k){return !["key","api_key","token","x-api-key"].includes(k);}).sort();for(var k of ks)u.searchParams.set(k,url.searchParams.get(k));return new Request(u.toString(),{method:"GET"});}
function __withTimeout(p,ms,fallback){return Promise.race([Promise.resolve(p).catch(function(){return fallback;}),new Promise(function(res){setTimeout(function(){res(fallback);},ms);})]);}
function __wrapR2(bucket){
  if(!bucket)return bucket;
  return {
    get:function(key){return __withTimeout(bucket.get(key),2500,null).then(function(obj){
      if(!obj)return null;
      return {body:obj.body,httpMetadata:obj.httpMetadata,
        text:function(){return __withTimeout(obj.text(),2500,"");},
        json:function(){return __withTimeout(obj.json(),2500,null);},
        arrayBuffer:function(){return __withTimeout(obj.arrayBuffer(),2500,new ArrayBuffer(0));}};
    });},
    put:function(){return Promise.reject(new Error("READ_ONLY_PUBLIC"));},
    delete:function(){return Promise.reject(new Error("READ_ONLY_PUBLIC"));}
  };
}
function __err(status,code,msg,extra){return new Response(JSON.stringify({valido:false,erro:code,mensagem:msg},null,2),{status:status,headers:Object.assign({},CORS_HEADERS,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"},extra||{})});}
var __POST_OK=new Set(["/api/rotas/calcular","/api/rotas","/api/rotas/tracking","/api/rotas/otimizar","/api/rotas/viagem/criar","/api/rotas/gps/celular"]);
var __HEAVY=new Set(["/api/rotas/calcular","/api/rotas","/api/rotas/tracking","/api/rotas/otimizar","/api/rotas/lojas","/api/rotas/buscar","/api/mapas/elevacao","/api/mapas/dados-locais"]);
var __CACHEABLE=new Map([["/health",60],["/status",60],["/api/rotas/pedagios",3600],["/api/rotas/geocoding",3600]]);

var __headersInlineDefault = {
  async fetch(request, env, ctx) {
    const t0 = Date.now();
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (env && env.ROTAS_R2) env = { ...env, ROTAS_R2: __wrapR2(env.ROTAS_R2) };
    if (pathname === "/api/rotas/viagem/criar" && request.method !== "POST") {
      return __err(405, "METHOD_NOT_ALLOWED", "Use POST.", { Allow: "POST, OPTIONS" });
    }
    if (!["GET", "HEAD"].includes(request.method) && !(request.method === "POST" && __POST_OK.has(pathname))) {
      return __err(405, "METHOD_NOT_ALLOWED", "Metodo nao permitido nesta rota publica somente leitura.", { Allow: __POST_OK.has(pathname) ? "GET, HEAD, POST, OPTIONS" : "GET, HEAD, OPTIONS" });
    }
    if (url.pathname.length > 512 || url.search.length > 4096) return __err(414, "URI_TOO_LONG", "URL longa demais.");
    for (const [k, v] of url.searchParams) {
      const maxLen = k === "pontos" ? 4096 : k === "paradas" ? 2048 : 512;
      if (v.length > maxLen) return __err(400, "PARAM_TOO_LONG", "Parametro " + k + " longo demais.");
    }
    for (const k of ["lat", "latitude"]) if (url.searchParams.has(k)) { const n = Number(url.searchParams.get(k)); if (!Number.isFinite(n) || n < -90 || n > 90) return __err(400, "LAT_INVALIDA", "lat fora de -90..90."); }
    for (const k of ["lng", "lon", "longitude"]) if (url.searchParams.has(k)) { const n = Number(url.searchParams.get(k)); if (!Number.isFinite(n) || n < -180 || n > 180) return __err(400, "LNG_INVALIDA", "lng fora de -180..180."); }
    if (request.method === "GET" && __CACHEABLE.has(pathname)) {
      try {
        const hit = await caches.default.match(__cacheKey(url));
        if (hit) { const h = new Headers(hit.headers); h.set("X-Cache", "HIT"); h.delete("X-RateLimit-Remaining"); h.delete("X-RateLimit-Reset"); return new Response(hit.body, { status: hit.status, headers: h }); }
      } catch (_) {}
    }
    const isMapTileOrAsset =
      pathname === '/' ||
      pathname === '/app' ||
      pathname === '/embed' ||
      pathname === '/health' ||
      pathname === '/status' ||
      pathname === '/styles.css' ||
      pathname === '/suite.css' ||
      pathname === '/brand/rotas-mark.svg' ||
      pathname === '/rotas-pro.js' ||
      pathname === '/maps-engine.js' ||
      pathname === '/municipios_geo.js' ||
      pathname.startsWith('/api/mapas/hq/') ||
      pathname.startsWith('/api/mapas/terreno/') ||
      pathname.startsWith('/api/mapas/sinalizacao/') ||
      pathname.startsWith('/api/mapas/tiles/') ||
      pathname.startsWith('/api/mapas/camadas/') ||
      pathname === '/api/mapas/pedagios';

    const auth = resolverPlano(request);
    const isWrite = pathname === '/api/rotas/viagem/criar';
    const effectiveConfig = isWrite ? { ...auth.config, rpm: 10 } : __HEAVY.has(pathname) ? { ...auth.config, rpm: 30 } : isMapTileOrAsset ? { ...auth.config, rpm: 1800 } : auth.config;
    const rl = checkRateLimit(isWrite ? `write_${auth.keyId}` : __HEAVY.has(pathname) ? `heavy_${auth.keyId}` : isMapTileOrAsset ? `tile_${auth.keyId}` : auth.keyId, effectiveConfig);
    if (!rl.ok) {
      return new Response(JSON.stringify(rl, null, 2), {
        status: 429,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': String(rl.retryAfterSec || 60), 'X-RateLimit-Limit': String(rl.limit), 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(Math.floor(rl.resetAt / 1000)), 'X-RateLimit-Scope': 'colo' }
      });
    }

    const jsonResp = (data, status = 200, cacheSecs = 0) => {
      const payload = {
        ...data,
        telemetria: {
          latencyMs: Date.now() - t0,
          edgePoP: request.cf ? request.cf.colo : 'ANYCAST',
          plano: auth.plano,
          limiteRestante: rl.remaining,
          timestamp: new Date().toISOString()
        }
      };
      const cacheable = cacheSecs > 0 && request.method === "GET" && status === 200;
      const resp = new Response(JSON.stringify(payload, null, 2), {
        status,
        headers: {
          ...CORS_HEADERS,
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': cacheable ? `public, max-age=${cacheSecs}, s-maxage=${cacheSecs}` : 'no-store',
          'X-RateLimit-Limit': String(rl.limit),
          'X-RateLimit-Remaining': String(rl.remaining),
          'X-RateLimit-Reset': String(Math.floor(rl.resetAt / 1000)),
          'X-RateLimit-Scope': 'colo',
          ...(cacheable ? { 'X-Cache': 'MISS' } : {})
        }
      });
      if (cacheable) { try { ctx.waitUntil(caches.default.put(__cacheKey(url), resp.clone())); } catch (_) {} }
      return resp;
    };

    if (request.method === "POST") {
      const cl = Number(request.headers.get("content-length") || 0);
      if (cl > 16384) return __err(413, "BODY_TOO_LARGE", "Corpo maximo 16 KB.");
      const raw = await request.text();
      if (raw.length > 16384) return __err(413, "BODY_TOO_LARGE", "Corpo maximo 16 KB.");
      if (raw.trim()) {
        let parsed;
        try { parsed = JSON.parse(raw); } catch (_) { return __err(400, "JSON_INVALIDO", "Corpo deve ser JSON valido."); }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return __err(400, "JSON_INVALIDO", "Corpo deve ser objeto JSON.");
        for (const k of ["origem", "destino", "modal", "placa", "motorista", "tema"]) {
          if (parsed[k] !== undefined && (typeof parsed[k] !== "string" || parsed[k].length > 160)) return __err(400, "CAMPO_INVALIDO", "Campo " + k + " deve ser texto curto.");
        }
        if (parsed.paradas !== undefined && (!Array.isArray(parsed.paradas) || parsed.paradas.length > 25 || parsed.paradas.some((p) => typeof p !== "string" || p.length > 160))) {
          return __err(400, "PARADAS_INVALIDAS", "paradas: maximo 25 textos curtos.");
        }
        for (const k of ["lat", "latitude", "lng", "longitude", "velocidade", "limiteKmh", "progresso", "eixos", "duracaoSegundos"]) {
          if (parsed[k] !== undefined && !Number.isFinite(Number(parsed[k]))) return __err(400, "CAMPO_INVALIDO", "Campo " + k + " deve ser numerico.");
        }
        if (parsed.lat !== undefined && (Number(parsed.lat) < -90 || Number(parsed.lat) > 90)) return __err(400, "LAT_INVALIDA", "lat fora de -90..90.");
        if (parsed.lng !== undefined && (Number(parsed.lng) < -180 || Number(parsed.lng) > 180)) return __err(400, "LNG_INVALIDA", "lng fora de -180..180.");
      }
      request = new Request(request.url, { method: "POST", headers: request.headers, body: raw || undefined });
    }
    // ── ASSETS ESTÁTICOS E CONSOLE OFICIAL ──
    if (pathname === '/styles.css' || pathname === '/suite.css') {
      return new Response(STYLES_CSS, {
        headers: { ...CORS_HEADERS, 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'public, max-age=120' }
      });
    }
    if (pathname === '/brand/rotas-mark.svg') {
      return new Response(ROTAS_MARK_SVG, {
        headers: { ...CORS_HEADERS, 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400' }
      });
    }
    if (pathname === '/rotas-pro.js') {
      return new Response(CLIENT_JS, {
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=300' }
      });
    }
    if (pathname === '/maps-engine.js') {
      return new Response(MAPS_ENGINE_JS, {
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=300' }
      });
    }
    if (pathname === '/municipios_geo.js') {
      return new Response(MUNICIPIOS_GEO_JS, {
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=300' }
      });
    }

    // ── CAMADA DE TILES VETORIAIS SOBERANOS (100% R2 + FALLBACK LOCAL DETERMINÍSTICO, ZERO TERCEIROS) ──
    if (pathname.startsWith('/api/mapas/tiles/') && pathname.endsWith('.json')) {
      const cleanPath = pathname.replace('/api/mapas/tiles/', '').replace('.json', '');
      const parts = cleanPath.split('/');
      if (parts.length === 3) {
      const __tz = Number(parts[0]), __tx = Number(parts[1]), __ty = Number(parts[2]);
      if (parts.length === 3 && (!Number.isInteger(__tz) || __tz < 0 || __tz > 16 || !Number.isInteger(__tx) || !Number.isInteger(__ty) || __tx < 0 || __ty < 0 || __tx >= 2 ** __tz || __ty >= 2 ** __tz)) {
        return __err(400, "TILE_INVALIDO", "z 0..16 e x,y dentro de 2^z.");
      }
        const [z, x, y] = parts;
        const r2Key = `tiles/${z}/${x}/${y}.json`;

        // 1. Checa Cache API do PoP Cloudflare (0 leituras R2)
        const cache = caches.default;
        const cachedResp = await cache.match(__cacheKey(url));
        if (cachedResp) return cachedResp;

        // 2. Checa Bucket R2 Soberano (rotas-mapas-r2)
        if (env && env.ROTAS_R2) {
          const obj = await env.ROTAS_R2.get(r2Key);
          if (obj) {
            const body = await obj.text();
            const resp = new Response(body, {
              status: 200,
              headers: {
                ...CORS_HEADERS,
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'public, max-age=604800, s-maxage=2592000',
                'X-Rotas-Tile-Source': 'R2-Sovereign-Cache'
              }
            });
            ctx.waitUntil(cache.put(__cacheKey(url), resp.clone()));
            return resp;
          }
        }

        // 3. Fallback Sintético Local Determinístico (Zero chamadas externas!)
        const synthTile = gerarTileSinteticoLocal(z, x, y);
        const synthResp = new Response(JSON.stringify(synthTile), {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=300, s-maxage=300',
            'X-Rotas-Tile-Source': 'Local-Deterministic-Fallback'
          }
        });
        ctx.waitUntil(cache.put(__cacheKey(url), synthResp.clone()));
        return synthResp;
      }
    }

    // ── TILES VETORIAIS DE ALTA FIDELIDADE (HQ v2, gzip no R2 → descompressão nativa no navegador) ──
    if (pathname === '/api/mapas/hq/index.json') {
      let idx = { tiles: {} };
      if (env && env.ROTAS_R2) {
        try {
          const obj = await env.ROTAS_R2.get('hq/index.json');
          if (obj) idx = await obj.json();
        } catch (_) {}
      }
      return new Response(JSON.stringify(idx), {
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=60' }
      });
    }

    if (pathname.startsWith('/api/mapas/hq/') && pathname.endsWith('.json')) {
      const parts = pathname.replace('/api/mapas/hq/', '').replace('.json', '').split('/').map((n) => parseInt(n, 10));
      if (parts.length === 3 && parts.every((n) => Number.isFinite(n) && n >= 0) && parts[0] <= 16 && parts[1] < 2 ** parts[0] && parts[2] < 2 ** parts[0]) {
        const [z, x, y] = parts;
        const cache = caches.default;
        const hit = await cache.match(__cacheKey(url));
        if (hit) return hit;
        if (env && env.ROTAS_R2) {
          const obj = await env.ROTAS_R2.get(`hq/${z}/${x}/${y}.json`);
          if (obj) {
            const resp = new Response(obj.body, {
              status: 200,
              headers: {
                ...CORS_HEADERS,
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Encoding': 'gzip',
                'Cache-Control': 'public, max-age=604800, s-maxage=2592000',
                'X-Rotas-Tile-Source': 'R2-HQ-v2'
              }
            });
            ctx.waitUntil(cache.put(__cacheKey(url), resp.clone()));
            return resp;
          }
        }
        return new Response(null, { status: 204, headers: { ...CORS_HEADERS, 'Cache-Control': 'public, max-age=60' } });
      }
    }

    // ── TOPOGRAFIA: GRADE DE ELEVAÇÃO 128x128 Int16 (R2, imutável → cache longo) ──
    if (pathname.startsWith('/api/mapas/terreno/') && pathname.endsWith('.bin')) {
      const parts = pathname.replace('/api/mapas/terreno/', '').replace('.bin', '').split('/').map((n) => parseInt(n, 10));
      if (parts.length === 3 && parts.every((n) => Number.isFinite(n) && n >= 0) && parts[0] <= 16 && parts[1] < 2 ** parts[0] && parts[2] < 2 ** parts[0]) {
        const [z, x, y] = parts;
        const binHeaders = {
          ...CORS_HEADERS,
          'Content-Type': 'application/octet-stream',
          'Cache-Control': 'public, max-age=2592000, immutable'
        };
        const cache = caches.default;
        const hit = await cache.match(__cacheKey(url));
        if (hit) return hit;
        if (env && env.ROTAS_R2) {
          const obj = await env.ROTAS_R2.get(`terrain/${z}/${x}/${y}.bin`);
          if (obj) {
            // Entrega a grade gzip com Content-Encoding: o navegador descomprime nativamente
            const resp = new Response(obj.body, {
              status: 200,
              encodeBody: 'manual',
              headers: { ...binHeaders, 'Content-Encoding': 'gzip', 'X-Rotas-Terrain': 'R2' }
            });
            ctx.waitUntil(cache.put(__cacheKey(url), resp.clone()));
            return resp;
          }
        }
        return new Response(null, { status: 204, headers: { ...binHeaders, 'Cache-Control': 'public, max-age=60' } });
      }
    }

    if (pathname === '/api/mapas/terreno/index.json') {
      let idx = { tiles: {} };
      if (env && env.ROTAS_R2) {
        try {
          const obj = await env.ROTAS_R2.get('terrain/index.json');
          if (obj) idx = await obj.json();
        } catch (_) {}
      }
      return new Response(JSON.stringify(idx), {
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }
      });
    }

    // ── ELEVAÇÃO PONTUAL OU PERFIL ALTIMÉTRICO (?pontos=lat,lng;lat,lng...) ──
    if (pathname === '/api/mapas/elevacao') {
      const pontosStr = url.searchParams.get('pontos');
      if (pontosStr) {
        const pontos = pontosStr.split(';').slice(0, 200).map((s) => {
          const [la, ln] = s.split(',').map(Number);
          return { lat: la, lng: ln };
        }).filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
        if (pontos.length < 2) return jsonResp({ valido: false, erro: 'Informe ao menos 2 pontos lat,lng separados por ;' }, 400);
        const perfil = await perfilAltimetrico(env, pontos, Math.min(128, pontos.length));
        return jsonResp({ valido: true, ...perfil });
      }
      const lat = parseFloat(url.searchParams.get('lat'));
      const lng = parseFloat(url.searchParams.get('lng'));
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return jsonResp({ valido: false, erro: 'Parâmetros lat e lng obrigatórios' }, 400);
      }
      const e = await elevacaoEm(env, lat, lng);
      return jsonResp({
        valido: Boolean(e),
        coordenadas: { lat, lng },
        altitudeM: e ? e.m : null,
        resolucaoZoom: e ? e.z : null,
        fonte: 'SRTM/GMTED (R2 soberano)'
      }, e ? 200 : 404);
    }

    // ── SINALIZAÇÃO VIÁRIA POR CÉLULA z12: SEMÁFOROS, RADARES, LOMBADAS E LIMITES DE VELOCIDADE ──
    if (pathname.startsWith('/api/mapas/sinalizacao/') && pathname.endsWith('.json')) {
      const parts = pathname.replace('/api/mapas/sinalizacao/', '').replace('.json', '').split('/').map((n) => parseInt(n, 10));
      if (parts.length === 2 && parts.every((n) => Number.isFinite(n) && n >= 0 && n < 4096)) {
        const cache = caches.default;
        const hit = await cache.match(__cacheKey(url));
        if (hit) return hit;
        const data = await lerShardSinal(env, parts[0], parts[1]);
        const resp = new Response(JSON.stringify(data), {
          headers: {
            ...CORS_HEADERS,
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=604800',
            'X-Rotas-Shard-Zoom': String(SINAL_SHARD_Z)
          }
        });
        ctx.waitUntil(cache.put(__cacheKey(url), resp.clone()));
        return resp;
      }
    }

    // ── DADOS LOCAIS DE UM PONTO: LIMITE DA VIA, RADARES, SEMÁFOROS, ALTITUDE E PEDÁGIO MAIS PRÓXIMO ──
    if (pathname === '/api/mapas/dados-locais') {
      const lat = parseFloat(url.searchParams.get('lat'));
      const lng = parseFloat(url.searchParams.get('lng'));
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return jsonResp({ valido: false, erro: 'Parâmetros lat e lng obrigatórios' }, 400);
      }
      return jsonResp(await dadosLocais(env, lat, lng));
    }

    // ── CICLO SEMAFÓRICO EM TEMPO REAL (TEMPO RESTANTE VERDE / AMARELO / VERMELHO) ──
    if (pathname === '/api/mapas/semaforos/tempo') {
      const lat = parseFloat(url.searchParams.get('lat'));
      const lng = parseFloat(url.searchParams.get('lng'));
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return jsonResp({ valido: false, erro: 'Parâmetros lat e lng obrigatórios' }, 400);
      }
      return jsonResp({
        valido: true,
        coordenadas: { lat, lng },
        cicloSemaforico: calcularCicloSemaforico(lat, lng)
      });
    }

    // ── TELEMETRIA DE VELOCIDADE REAL / GPS PARA MODAIS (A PÉ, BIKE, MOTO, CARRO) ──
    if (pathname === '/api/rotas/velocidade') {
      const lat = parseFloat(url.searchParams.get('lat'));
      const lng = parseFloat(url.searchParams.get('lng'));
      const modal = url.searchParams.get('modal') || 'carro';
      const velGpsRaw = url.searchParams.get('velocidadeGps') || url.searchParams.get('speed');
      const velGps = velGpsRaw !== null && velGpsRaw !== undefined ? parseFloat(velGpsRaw) : null;

      let limiteKmh = 50;
      let viaInfo = null;
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        try {
          const loc = await dadosLocais(env, lat, lng);
          if (loc && loc.limiteVelocidade && loc.limiteVelocidade.kmh) {
            limiteKmh = loc.limiteVelocidade.kmh;
            viaInfo = loc.limiteVelocidade.via;
          }
        } catch (_) {}
      }

      const telemetria = calcularTelemetriaVelocidade({
        modal,
        limiteKmh,
        velocidadeGps: velGps
      });

      return jsonResp({
        ...telemetria,
        viaNome: viaInfo,
        coordenadas: Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null
      });
    }

    // ── MAP MATCHING / SNAP TO ROAD: ENCAIXA GPS DO CELULAR NA RUA MAIS PRÓXIMA ──
    if (pathname === '/api/rotas/gps/snap' || pathname === '/api/rotas/gps/acompanhar') {
      const lat = parseFloat(url.searchParams.get('lat'));
      const lng = parseFloat(url.searchParams.get('lng'));
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return jsonResp({ valido: false, erro: 'Parâmetros lat e lng obrigatórios' }, 400);
      }
      const heading = url.searchParams.get('heading') ? parseFloat(url.searchParams.get('heading')) : null;
      const speed = url.searchParams.get('speed') ? parseFloat(url.searchParams.get('speed')) : null;

      const snap = ajustarGpsNaMalhaViaria(lat, lng, null, 65);
      return jsonResp({
        ...snap,
        velocidadeKmh: speed,
        headingOriginal: heading,
        timestamp: new Date().toISOString()
      });
    }

    // ── PRAÇAS DE PEDÁGIO PARA O MAPA (TABELA ANTT COM TARIFAS + PRAÇAS OSM NACIONAIS) ──
    if (pathname === '/api/mapas/pedagios') {
      const lista = await listarPedagiosMapa(env);
      return new Response(JSON.stringify({ valido: true, total: lista.length, pracas: lista }), {
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=86400' }
      });
    }

    // ── BUSCA / AUTOCOMPLETE SOBERANO DE RUAS, POIS E CIDADES (R2 INDEX) ──
    if (pathname === '/api/rotas/buscar') {
      const q = (url.searchParams.get('q') || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      if (q.length < 2) {
        return jsonResp({ valido: true, resultados: [] });
      }
      let results = [];
      const exactCities = [];
      const prefixCities = [];
      for (const [k, val] of Object.entries(GEO_MUNICIPIOS_NOME)) {
        const [cid, uf] = k.split('_');
        if (cid === q) exactCities.push([cid, uf, val]);
        else if (cid.startsWith(q)) prefixCities.push([cid, uf, val]);
      }
      for (const [cid, uf, val] of [...exactCities, ...prefixCities]) {
        const nomeFmt = cid.replace(/\b\w/g, (c) => c.toUpperCase());
        results.push({ n: `${nomeFmt} / ${uf.toUpperCase()}`, c: `${nomeFmt} - ${uf.toUpperCase()}`, t: 'municipio_ibge', lat: val[0], lng: val[1] });
        if (results.length >= 5) break;
      }
      if (env && env.ROTAS_R2 && results.length < 12) {
        try {
          const idxObj = await env.ROTAS_R2.get('geo/places-index.json');
          if (idxObj) {
            const allPlaces = (await idxObj.json()) || [];
            for (const item of allPlaces) {
              const normN = item.n.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
              if (normN.includes(q)) {
                results.push(item);
                if (results.length >= 12) break;
              }
            }
          }
        } catch (_) {}
      }
      if (results.length < 12) {
        for (const [k, val] of Object.entries(GEO_MUNICIPIOS_NOME)) {
          const [cid, uf] = k.split('_');
          if (cid.includes(q)) {
            const nomeFmt = cid.replace(/\b\w/g, (c) => c.toUpperCase());
            const dup = results.some((r) => r.c && r.c.toLowerCase().startsWith(cid) && Math.abs(r.lat - val[0]) < 0.15);
            if (!dup) {
              results.push({ n: `${nomeFmt} / ${uf.toUpperCase()}`, c: `${nomeFmt} - ${uf.toUpperCase()}`, t: 'municipio_ibge', lat: val[0], lng: val[1] });
              if (results.length >= 12) break;
            }
          }
        }
      }
      if (results.length === 0) {
        const g = geocodificarLocal(url.searchParams.get('q'));
        if (g.valido) {
          results.push({ n: g.rotulo, c: g.cidade, t: g.tipoResolvido, lat: g.lat, lng: g.lng });
        }
      }
      return jsonResp({ valido: true, query: q, total: results.length, resultados: results });
    }

    // ── CAMADA DE LOJAS & COMÉRCIOS ATIVOS SHARDED POR CÉLULA z12 (ESCALA PARA MILHÕES DE EMPRESAS NO R2) ──
    if (pathname === '/api/rotas/lojas') {
      const lat = parseFloat(url.searchParams.get('lat') || '-23.5614');
      const lng = parseFloat(url.searchParams.get('lng') || '-46.6558');
      const raioKm = Math.min(20, Math.max(0.2, parseFloat(url.searchParams.get('raioKm') || '2.5')));
      const categoria = (url.searchParams.get('categoria') || 'todas').toLowerCase().trim();
      const q = (url.searchParams.get('q') || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const limite = Math.min(300, Math.max(1, parseInt(url.searchParams.get('limite') || '150', 10) || 150));

      // 1. Calcula células z12 que cobrem o ponto + vizinhança imediata (máx 4 shards)
      const centerT = deg2num(lat, lng, 12);
      const shardCoords = [
        { x: centerT.x, y: centerT.y },
        { x: centerT.x + 1, y: centerT.y },
        { x: centerT.x - 1, y: centerT.y },
        { x: centerT.x, y: centerT.y + 1 },
        { x: centerT.x, y: centerT.y - 1 }
      ];

      let baseLojas = [];
      let totalShardsLidos = 0;

      if (env && env.ROTAS_R2) {
        const shardPromises = shardCoords.map(async (sc) => {
          try {
            const obj = await env.ROTAS_R2.get(`stores/12/${sc.x}/${sc.y}.json`);
            if (obj) {
              totalShardsLidos++;
              return await obj.json();
            }
          } catch (_) {}
          return [];
        });
        const arrays = await Promise.all(shardPromises);
        for (const arr of arrays) {
          if (Array.isArray(arr) && arr.length) baseLojas.push(...arr);
        }

        // Fallback para POIs reais do tile HQ z14 da região se não houver shard z12 de lojas
        if (baseLojas.length === 0) {
          try {
            const hq14 = deg2num(lat, lng, 14);
            const hqObj = await env.ROTAS_R2.get(`hq/14/${hq14.x}/${hq14.y}.json`);
            if (hqObj) {
              const buf = await new Response(hqObj.body.pipeThrough(new DecompressionStream('gzip'))).json();
              const tl = (() => {
                const n = 2 ** 14;
                const lng0 = (hq14.x / n) * 360 - 180;
                const lr0 = Math.atan(Math.sinh(Math.PI * (1 - (2 * hq14.y) / n)));
                const lng1 = ((hq14.x + 1) / n) * 360 - 180;
                const lr1 = Math.atan(Math.sinh(Math.PI * (1 - (2 * (hq14.y + 1)) / n)));
                return { lat0: (lr0 * 180) / Math.PI, lng0, lat1: (lr1 * 180) / Math.PI, lng1 };
              })();
              const rev = geocodificarReverso(lat, lng);
              const mapCat = (k = '', s = '') => {
                const ks = `${k} ${s}`;
                if (/restaurant|fast_food|cafe|bar|bakery|food/.test(ks)) return ['alimentacao', 'Alimentação'];
                if (/hospital|clinic|pharmacy|doctors|dentist/.test(ks)) return ['saude', 'Saúde / Farmácia'];
                if (/shop|supermarket|grocery|mall|convenience|clothing/.test(ks)) return ['varejo', 'Comércio Varejista'];
                return ['servicos', 'Serviços / Local'];
              };
              for (let i = 0; i < (buf.poi || []).length; i++) {
                const p = buf.poi[i];
                if (!p.n || !p.p) continue;
                const [cat, sub] = mapCat(p.k, p.s);
                baseLojas.push({
                  id: `hq_${hq14.x}_${hq14.y}_${i}`,
                  n: p.n,
                  cat,
                  sub,
                  c: rev.municipio || 'Brasil',
                  lat: Number((tl.lat0 + (p.p[1] / 4096) * (tl.lat1 - tl.lat0)).toFixed(6)),
                  lng: Number((tl.lng0 + (p.p[0] / 4096) * (tl.lng1 - tl.lng0)).toFixed(6))
                });
              }
            }
          } catch (_) {}
        }

        // Fallback final para geo/lojas-ativas.json
        if (baseLojas.length === 0) {
          if (!memLojasCache) {
            try {
              const obj = await env.ROTAS_R2.get('geo/lojas-ativas.json');
              if (obj) memLojasCache = await obj.json();
            } catch (_) {}
          }
          if (Array.isArray(memLojasCache)) baseLojas = memLojasCache;
        }
      }

      const filtradas = [];
      const dLatMax = raioKm / 111.0;
      const dLngMax = raioKm / 95.0;

      for (const lj of baseLojas) {
        if (Math.abs(lj.lat - lat) > dLatMax || Math.abs(lj.lng - lng) > dLngMax) continue;
        if (categoria !== 'todas' && lj.cat !== categoria) continue;
        if (q) {
          const normN = lj.n.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
          if (!normN.includes(q)) continue;
        }
        const dist = calcularDistanciaHaversineKm(lat, lng, lj.lat, lj.lng);
        if (dist <= raioKm) {
          filtradas.push({
            id: lj.id,
            nome: lj.n,
            categoria: lj.cat,
            subcategoria: lj.sub,
            cidade: lj.c,
            lat: lj.lat,
            lng: lj.lng,
            cnpj: lj.cnpj || null,
            cnae: lj.cnae || null,
            endereco: lj.end || null,
            cep: lj.cep || null,
            telefone: lj.tel || null,
            situacaoPresumida: 'ATIVA',
            distanciaKm: Number(dist.toFixed(2)),
            distanciaMetros: Math.round(dist * 1000),
            tempoAPeMin: Math.max(1, Math.round((dist / 4.5) * 60)),
            tempoMotoMin: Math.max(1, Math.round((dist / 32.0) * 60)),
            cnpjProBuscaUrl: lj.cnpj
              ? `https://cnpj-pro-api.maputo3.workers.dev/api/cnpj/${lj.cnpj}`
              : `https://cnpj-pro-api.maputo3.workers.dev/api/cnpj/busca?q=${encodeURIComponent(lj.n)}`
          });
        }
      }

      filtradas.sort((a, b) => a.distanciaKm - b.distanciaKm);
      const sliced = filtradas.slice(0, limite);

      return jsonResp({
        valido: true,
        centro: { lat, lng },
        raioKm,
        categoria,
        arquitetura: totalShardsLidos > 0 ? 'R2_Sharded_z12' : 'R2_Global_Fallback',
        shardsLidos: totalShardsLidos,
        lojasAnalisadasNaCelula: baseLojas.length,
        totalEncontradasNoRaio: filtradas.length,
        exibindo: sliced.length,
        lojas: sliced
      });
    }

    // ── CAMADAS NACIONAIS DO BRASIL (IBGE UFs + RIOS + RODOVIAS + MANCHAS URBANAS DO R2) ──
    if (pathname === '/api/mapas/camadas/brasil.json') {
      const cache = caches.default;
      const cached = await cache.match(__cacheKey(url));
      if (cached) return cached;

      let ufs = [], roads = [], rivers = [], urban = [];
      if (env && env.ROTAS_R2) {
        const [oUfs, oRoads, oRivers, oUrban] = await Promise.all([
          env.ROTAS_R2.get('geo/br-ufs.json'),
          env.ROTAS_R2.get('geo/br-roads.json'),
          env.ROTAS_R2.get('geo/br-rivers.json'),
          env.ROTAS_R2.get('geo/br-urban.json')
        ]);
        if (oUfs) ufs = (await oUfs.json()) || [];
        if (oRoads) roads = (await oRoads.json()) || [];
        if (oRivers) rivers = (await oRivers.json()) || [];
        if (oUrban) urban = (await oUrban.json()) || [];
      }

      const payload = JSON.stringify({ ufs, roads, rivers, urban, cidades: CAPITAIS_E_POLOS_BR });
      const resp = new Response(payload, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=604800, s-maxage=2592000'
        }
      });
      ctx.waitUntil(cache.put(__cacheKey(url), resp.clone()));
      return resp;
    }

    // ── ROTA EMBED INTERATIVO (IFRAME PARA SITES DE CLIENTES) ──
    if (pathname === '/embed') {
      const orig = url.searchParams.get('origem') || '01310-100';
      const dest = url.searchParams.get('destino') || '04538-133';
      const tema = url.searchParams.get('tema') === 'light' ? 'light' : 'dark';
      const embedHtml = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1.0"/><title>Rotas Maps Embed</title><style>html,body,#map-wrap{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#0b1120;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;}</style></head><body><div id="map-wrap"><canvas id="rotas-canvas"></canvas></div><script type="module">import { RotasMapEngine } from '/maps-engine.js'; const engine = new RotasMapEngine(document.getElementById('rotas-canvas'), { theme: '${tema}', zoom: 13.5 }); fetch('/api/rotas/calcular?origem=${encodeURIComponent(orig)}&destino=${encodeURIComponent(dest)}').then(r=>r.json()).then(d=>{ if(d.valido) engine.setRoute(d, true); });</script></body></html>`;
      return new Response(embedHtml, {
        headers: { ...CORS_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'ALLOWALL', 'Content-Security-Policy': 'frame-ancestors *' }
      });
    }

    const accept = request.headers.get('Accept') || '';
    if ((pathname === '/' || pathname === '/app') && !accept.includes('application/json')) {
      return new Response(HTML_INDEX, {
        headers: { ...CORS_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=60' }
      });
    }

    if (pathname === '/health' || pathname === '/status') {
      return jsonResp({
        ok: true,
        servico: 'Rotas & Mapas Pro API',
        versao: '1.0.0',
        coberturaMunicipiosIbge: 5570,
        pracasPedagioMonitoradas: PRACAS_PEDAGIO_BRASIL.length,
        fonteDados: "tiles e malha viaria em R2 proprio derivados de OpenStreetMap (credito na landing), municipios IBGE/DNE embutidos (5571 registros em /municipios_geo.js, conferido em 2026-12-15) e catalogo embutido de pedagios (16 pracas, tarifas fixas sem data declarada; nao e consulta ANTT/concessionaria em tempo real); precos de combustivel por tabela fixa sem data declarada (estimativa); tracking e simulacao (posicao simulada, nao e GPS real); integracoes somente com APIs proprias (ceps, cnpj, placas, pixvalidator)",
        fonteExternaTempoReal: "nenhuma: sem OSRM, Google Maps ou Mapbox em tempo de execucao"
      }, 200, 60);
    }

    // ── 1. ROTA: CALCULAR ROTA COMPLETA (URBANA / RODOVIÁRIA / PEDÁGIOS / COMBUSTÍVEL / PIX) ──
    if (pathname === '/api/rotas/calcular' || pathname === '/api/rotas') {
      let params = {
        origem: url.searchParams.get('origem') || '01310-100',
        destino: url.searchParams.get('destino') || '04538-133',
        modal: url.searchParams.get('modal') || 'carro',
        placa: url.searchParams.get('placa') || '',
        eixos: url.searchParams.get('eixos') || '3'
      };
      if (request.method === 'POST') {
        try {
          const body = await request.json();
          params = { ...params, ...body };
        } catch (_) {}
      }
      params.origem = __paraEntradaRota(await resolverLocalAsync(params.origem), params.origem);
      params.destino = __paraEntradaRota(await resolverLocalAsync(params.destino), params.destino);
      const res = calcularRotaCompleta(params);
      await enriquecerRotaComAStar(res, env);
      await enriquecerRotaComSinalizacao(res, env);
      return jsonResp(res, res.valido ? 200 : 400);
    }

    // ── 2. ROTA: TRACKING AO VIVO EM TEMPO REAL (ESTILO UBER / IFOOD) ──
    if (pathname === '/api/rotas/tracking') {
      let params = {
        origem: url.searchParams.get('origem') || '01310-100',
        destino: url.searchParams.get('destino') || '04538-133',
        modal: url.searchParams.get('modal') || 'carro',
        placa: url.searchParams.get('placa') || 'BRA2E19',
        progresso: url.searchParams.get('progresso') || '45',
        motorista: url.searchParams.get('motorista') || undefined
      };
      if (request.method === 'POST') {
        try {
          const body = await request.json();
          params = { ...params, ...body };
        } catch (_) {}
      }
      params.origem = __paraEntradaRota(await resolverLocalAsync(params.origem), params.origem);
      params.destino = __paraEntradaRota(await resolverLocalAsync(params.destino), params.destino);
      const res = calcularTrackingViagemAoVivo(params);
      if (res.valido && res.rotaBase) {
        await enriquecerRotaComAStar(res.rotaBase, env);
        await enriquecerRotaComSinalizacao(res.rotaBase, env);
      }
      return jsonResp(res, res.valido ? 200 : 400);
    }

    // ── 3. ROTA: RENDERIZADOR DE MAPA VETORIAL SVG (PARA TAG <IMG> OU EMBED) ──
    if (pathname === '/api/rotas/mapa.svg' || pathname === '/api/rotas/mapa-svg') {
      const params = {
        origem: url.searchParams.get('origem') || '01310-100',
        destino: url.searchParams.get('destino') || '04538-133',
        modal: url.searchParams.get('modal') || 'carro',
        placa: url.searchParams.get('placa') || 'BRA2E19',
        progresso: url.searchParams.get('progresso') || '45',
        tema: url.searchParams.get('tema') || 'dark'
      };
      const svg = renderizarMapaRotaSvg(params);
      return new Response(svg, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'no-store'
        }
      });
    }

    // ── 4. ROTA: OTIMIZADOR DE ENTREGAS MULTI-PARADAS (TSP 2-OPT) ──
    if (pathname === '/api/rotas/otimizar') {
      let origem = url.searchParams.get('origem') || '01310-100';
      let paradasStr = url.searchParams.get('paradas') || '04626-911,01001-000,04571-010,04094-050';
      let paradas = paradasStr.split(',').map((s) => s.trim()).filter(Boolean);
      let retornarOrigem = url.searchParams.get('retornarOrigem') !== 'false';
      let modal = url.searchParams.get('modal') || 'moto';

      if (request.method === 'POST') {
        try {
          const body = await request.json();
          if (body.origem) origem = body.origem;
          if (Array.isArray(body.paradas)) paradas = body.paradas;
          if (body.retornarOrigem !== undefined) retornarOrigem = Boolean(body.retornarOrigem);
          if (body.modal) modal = body.modal;
        } catch (_) {}
      }

      if (paradas.length > 25 || paradas.some((p) => typeof p !== "string" || p.length > 160)) {
      return jsonResp({ valido: false, erro: "PARADAS_INVALIDAS", mensagem: "Maximo 25 paradas." }, 400);
    }
    origem = __paraEntradaRota(await resolverLocalAsync(origem), origem);
    paradas = await Promise.all(paradas.map(async (p) => __paraEntradaRota(await resolverLocalAsync(p), p)));
    const res = otimizarRotaMultiParadas({ origem, paradas, retornarOrigem, modal });
      return jsonResp(res, res.valido ? 200 : 400);
    }

    // ── 5. ROTA: GEOCODIFICAÇÃO DIRETA & REVERSA (5.570 MUNICÍPIOS IBGE + SHARDS CEP REAIS R2) ──
    if (pathname === '/api/rotas/geocoding/reverso') {
      const lat = url.searchParams.get('lat') || '-23.5614';
      const lng = url.searchParams.get('lng') || '-46.6558';
      const res = geocodificarReverso(lat, lng);
      if (res.valido && env && env.ROTAS_R2) {
        try {
          const nLat = parseFloat(lat);
          const nLng = parseFloat(lng);
          const t = deg2num(nLat, nLng, 12);
          let best = null;
          let bestD = 3.0; // máx 3 km
          const cepObj = await env.ROTAS_R2.get(`cep/12/${t.x}/${t.y}.json`);
          if (cepObj) {
            const pts = (await cepObj.json()) || [];
            for (const p of pts) {
              const d = calcularDistanciaHaversineKm(nLat, nLng, p[0], p[1]);
              if (d < bestD) { bestD = d; best = { cep: p[2], street: p[3], suburb: p[4], d }; }
            }
          }
          if (!best) {
            const stObj = await env.ROTAS_R2.get(`stores/12/${t.x}/${t.y}.json`);
            if (stObj) {
              const sts = (await stObj.json()) || [];
              for (const s of sts) {
                if (!s.cep) continue;
                const d = calcularDistanciaHaversineKm(nLat, nLng, s.lat, s.lng);
                if (d < bestD) { bestD = d; best = { cep: s.cep, street: s.end || '', suburb: '', d }; }
              }
            }
          }
          if (best && best.cep) {
            res.cepEstimado = best.cep;
            res.precisao = 'cep_real_r2';
            res.distanciaCepKm = Number(best.d.toFixed(3));
            if (best.street) res.logradouroSugerido = best.street;
            if (best.suburb) res.bairroSugerido = best.suburb;
            res.enderecoFormatado = [
              best.street || res.logradouroSugerido,
              best.suburb || res.bairroSugerido,
              `${res.municipio}/${res.uf} (${best.cep})`
            ].filter(Boolean).join(' — ');
          }
        } catch (_) {}
      }
      return jsonResp(res, res.valido ? 200 : 400);
    }

    if (pathname === '/api/rotas/geocoding') {
      const q = url.searchParams.get('q') || url.searchParams.get('local') || '01310-100';
      const res = await resolverLocalAsync(q);
      return jsonResp(res, res.valido ? 200 : 400, res.valido ? 3600 : 0);
    }

    // ── 6. ROTA: CRIAR E CONSULTAR SESSÃO DE VIAGEM AO VIVO (INTERPOLAÇÃO POR TIMESTAMP) ──
    if (pathname === '/api/rotas/viagem/criar') {
      let body = {};
      if (request.method === 'POST') {
        try { body = await request.json(); } catch (_) {}
      }
      const origem = body.origem || url.searchParams.get('origem') || '01310-100';
      const destino = body.destino || url.searchParams.get('destino') || '04538-133';
      const modal = body.modal || url.searchParams.get('modal') || 'moto';
      const placa = body.placa || url.searchParams.get('placa') || 'BRA2E19';
      const duracaoSegundos = Math.min(86400, Math.max(30, parseInt(body.duracaoSegundos || '300', 10) || 300));

      const tripObj = {
        origem: String(origem).slice(0, 160),
        destino: String(destino).slice(0, 160),
        modal: String(modal).slice(0, 32),
        placa: String(placa).slice(0, 16),
        createdAt: Date.now(),
        duracaoMs: duracaoSegundos * 1000
      };
      // BU: stateless, publico somente leitura - nada e gravado no R2.
      const id = "trp2_" + __b64urlEnc(JSON.stringify(tripObj));

      const trackingInicial = calcularTrackingViagemAoVivo({ origem, destino, modal, placa, progresso: 0, viagemId: id });
      return jsonResp({
        criada: true,
        viagemId: id,
        trackingUrl: `/api/rotas/viagem/${id}`,
        mapaSvgUrl: `/api/rotas/viagem/${id}/mapa.svg`,
        estadoInicial: trackingInicial
      });
    }

    if (pathname.startsWith('/api/rotas/viagem/')) {
      const partes = pathname.replace('/api/rotas/viagem/', '').split('/');
      const id = partes[0];
      const isSvg = partes[1] === 'mapa.svg';
      if (partes.length > 2 || (partes.length === 2 && !isSvg)) return jsonResp({ valido: false, erro: 'ROTA_NAO_ENCONTRADA' }, 404);
      let trip = null;
      if (id.startsWith('trp2_') && id.length <= 1024) {
        try {
          const d = JSON.parse(__b64urlDec(id.slice(5)));
          if (d && typeof d.origem === 'string' && typeof d.destino === 'string' && Number.isFinite(d.createdAt) && Number.isFinite(d.duracaoMs)) {
            trip = { origem: d.origem.slice(0, 160), destino: d.destino.slice(0, 160), modal: String(d.modal || 'moto').slice(0, 32), placa: String(d.placa || '').slice(0, 16), createdAt: d.createdAt, duracaoMs: Math.min(86400000, Math.max(30000, d.duracaoMs)) };
          }
        } catch (_) {}
      } else if (/^trp_[a-z0-9_]{4,64}$/.test(id) && env) {
        trip = await lerViagemR2(env, id);
      }
      if (!trip) return jsonResp({ valido: false, erro: 'VIAGEM_NAO_ENCONTRADA' }, 404);
      const elapsed = Date.now() - trip.createdAt;
      const prog = Math.min(100, Math.max(0, Math.round((elapsed / trip.duracaoMs) * 100)));
      const params = { ...trip, progresso: prog, viagemId: id };

      if (isSvg) {
        const svg = renderizarMapaRotaSvg(params);
        return new Response(svg, {
          status: 200,
          headers: { ...CORS_HEADERS, 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-store' }
        });
      }
      return jsonResp(calcularTrackingViagemAoVivo(params));
    }

    // ── 7. ROTA: GPS CELULAR — SNAP-TO-ROAD + TELEMETRIA DE VELOCIDADE ──
    // Ativa o GPS do celular, bate a coordenada na malha viária e retorna
    // velocidade, status de segurança e posição corrigida no asfalto.
    if (pathname === '/api/rotas/gps/celular') {
      let params = {};
      if (request.method === 'POST') {
        try { params = await request.json(); } catch (_) {}
      } else {
        const lat = url.searchParams.get('lat');
        const lng = url.searchParams.get('lng');
        const velocidade = url.searchParams.get('velocidade');
        const modal = url.searchParams.get('modal') || 'carro';
        const limiteKmh = url.searchParams.get('limiteKmh') || '50';
        const placa = url.searchParams.get('placa') || 'BRA2E19';
        params = { lat, lng, velocidade, modal, limiteKmh, placa };
      }

      const lat = params.lat || params.latitude;
      const lng = params.lng || params.longitude;
      const velocidadeGps = params.velocidade !== undefined ? Number(params.velocidade) : null;
      const modal = params.modal || 'carro';
      const limiteKmh = Number(params.limiteKmh || 50);
      const placa = params.placa || 'BRA2E19';

      // Snap-to-road na malha viária (sem rota ativa ainda; apenas corridors conhecidos)
      const snap = ajustarGpsNaMalhaViaria(lat, lng, null, 60);

      // Telemetria de velocidade por modal
      const telemetria = calcularTelemetriaVelocidade({
        modal,
        velocidadeGps,
        limiteKmh,
        placa
      });

      return jsonResp({
        valido: snap.valido,
        gpsBruto: { lat: Number(lat), lng: Number(lng) },
        posicaoCorrigida: snap.valido ? snap.bestPoint : { lat: Number(lat), lng: Number(lng) },
        nomeVia: snap.nomeVia || null,
        heading: snap.bestHeading,
        distanciaSnapM: snap.valido ? Math.round(snap.bestDist) : null,
        telemetria,
        placa,
        timestamp: Date.now()
      });
    }

    // ── 8. ROTA: VELOCIDADE POR MODAL (API DEDICADA PARA MOTORISTA E ACOMPANHANTE) ──
    if (pathname === '/api/rotas/velocidade/modal') {
      const velocidade = url.searchParams.get('velocidade');
      const modal = url.searchParams.get('modal') || 'carro';
      const limiteKmh = Number(url.searchParams.get('limiteKmh') || '50');
      const placa = url.searchParams.get('placa') || 'BRA2E19';

      const velocidadeGps = velocidade !== undefined ? Number(velocidade) : null;
      const telemetria = calcularTelemetriaVelocidade({
        modal,
        velocidadeGps,
        limiteKmh,
        placa
      });

      return jsonResp({
        valido: true,
        modal,
        velocidadeGps,
        limiteKmh,
        telemetria,
        placa,
        timestamp: Date.now()
      });
    }

    // ── 9. ROTA: LISTA DE PRAÇAS DE PEDÁGIO DO BRASIL ──
    if (pathname === '/api/rotas/pedagios') {
      const uf = (url.searchParams.get('uf') || '').toUpperCase().trim();
      const lista = uf ? PRACAS_PEDAGIO_BRASIL.filter((p) => p.uf === uf) : PRACAS_PEDAGIO_BRASIL;
      return jsonResp({ valido: true, total: lista.length, pracas: lista }, 200, 3600);
    }

    return jsonResp({
      erro: 'ROTA_NAO_ENCONTRADA',
      endpointsDisponiveis: [
        'GET /api/rotas/calcular?origem=01310-100&destino=04538-133&modal=moto&placa=BRA2E19',
        'GET /api/rotas/tracking?origem=01310-100&destino=04538-133&progresso=65',
        'GET /api/rotas/mapa.svg?origem=01310-100&destino=04538-133&progresso=65&tema=dark',
        'POST /api/rotas/otimizar',
        'GET /api/rotas/geocoding?q=01310-100',
        'GET /api/rotas/geocoding/reverso?lat=-23.5614&lng=-46.6558',
        'POST /api/rotas/viagem/criar',
        'GET /api/rotas/pedagios',
        'GET /api/mapas/pedagios',
        'GET /api/mapas/elevacao?lat=-23.5614&lng=-46.6558',
        'GET /api/mapas/elevacao?pontos=-23.56,-46.65;-23.60,-46.70',
        'GET /api/mapas/dados-locais?lat=-23.5614&lng=-46.6558',
        'GET /api/mapas/sinalizacao/{x}/{y}.json (célula z12)',
        'GET /api/mapas/terreno/{z}/{x}/{y}.bin (grade Int16 128x128)',
        'GET/POST /api/rotas/gps/celular?lat=-23.5614&lng=-46.6558&velocidade=45&modal=carro&limiteKmh=50',
        'GET /api/rotas/velocidade/modal?modal=carro&velocidade=45&limiteKmh=50'
      ]
    }, 404);
  }
};

// --- headers lote 20261216: nosniff/referrer/reset epoch/Allow em toda resposta ---
var __headersOrigDefault = __headersInlineDefault;
var __headersWrapper = {
  async fetch(request, env, ctx) {
    const res = await __headersOrigDefault.fetch(request, env, ctx);
    const headers = new Headers(res.headers);
    if (!headers.has("X-Content-Type-Options")) headers.set("X-Content-Type-Options", "nosniff");
    if (!headers.has("Referrer-Policy")) headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
    const nowSec = Math.floor(Date.now() / 1000);
    const resetRaw = headers.get("X-RateLimit-Reset");
    if (!resetRaw) {
      const retry = Number(headers.get("Retry-After"));
      const delta = res.status === 429 && Number.isFinite(retry) && retry > 0 ? Math.ceil(retry) : 60;
      headers.set("X-RateLimit-Reset", String(nowSec + delta));
    } else if (/^\d+$/.test(resetRaw.trim())) {
      const n = Number(resetRaw.trim());
      if (n > 1e12) headers.set("X-RateLimit-Reset", String(Math.floor(n / 1000)));
      else if (n > 0 && n < 1e9) headers.set("X-RateLimit-Reset", String(nowSec + Math.ceil(n)));
    } else {
      const parsed = Date.parse(resetRaw);
      headers.set("X-RateLimit-Reset", String(Number.isFinite(parsed) ? Math.floor(parsed / 1000) : nowSec + 60));
    }
    if (headers.has("X-RateLimit-Limit") && !headers.has("X-RateLimit-Remaining")) {
      headers.set("X-RateLimit-Remaining", headers.get("X-RateLimit-Limit"));
    }
    if (res.status === 405 && !headers.has("Allow")) headers.set("Allow", "GET, HEAD, OPTIONS");
    const expose = new Set((headers.get("Access-Control-Expose-Headers") || "").split(",").map((x) => x.trim()).filter(Boolean));
    ["X-RateLimit-Limit","X-RateLimit-Remaining","X-RateLimit-Reset","X-RateLimit-Scope","Retry-After","Allow"].forEach((h) => expose.add(h));
    headers.set("Access-Control-Expose-Headers", [...expose].join(", "));
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
};
if (__headersOrigDefault && typeof __headersOrigDefault.scheduled === "function") {
  __headersWrapper.scheduled = (...args) => __headersOrigDefault.scheduled(...args);
}
export default __headersWrapper;
