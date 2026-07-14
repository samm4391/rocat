const CHECK_INTERVAL_MINUTES = 0.1;
// Limites por tipo para evitar que IDs antigos sejam dropados incorretamente
const MAX_PER_TYPE = 200; // inbound_, outbound_, completed_, counter_

// ─── Rolimons: mapa de face asset (dynamic head) → bundle ─────────────────────
// Itens "dynamic head" (rostos) são trocados usando o assetId do rosto em si,
// que normalmente NÃO tem recentAveragePrice na API da Roblox (fica 0/null).
// O valor real do item está associado ao bundle, então usamos o mapeamento
// da Rolimons para resolver o bundle correto e então o RAP/valor dele.
const ROLIMONS_FACE_MAP_URL = 'https://api.rolimons.com/items/v1/faceassetbundlemap';
const ROLIMONS_ITEM_DETAILS_URL = 'https://api.rolimons.com/items/v2/itemdetails';
const ROLIMONS_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 horas

let rolimonsFaceMapCache = null;    // { faceAssetId(string): bundleId(number) }
let rolimonsItemValuesCache = null; // { itemId(string): rap(number) }

// Estado em memória — pode ser perdido quando o service worker dorme
let knownTradeIds = new Set();
let currentUserId = null;
let initialized = false;

// ─── Inicialização ────────────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(async () => {
  await initialize();
  setupAlarm();
  // Na instalação, faz uma varredura silenciosa para marcar todas as trades existentes
  await seedKnownTrades();
});

chrome.runtime.onStartup.addListener(async () => {
  await initialize();
  setupAlarm();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'checkTrades') {
    // Sempre garante que o estado está carregado antes de verificar
    // (o service worker pode ter sido reiniciado desde o último ciclo)
    if (!initialized) {
      await initialize();
    }
    await checkTrades();
  }
});

function setupAlarm() {
  chrome.alarms.get('checkTrades', (existing) => {
    if (!existing) {
      chrome.alarms.create('checkTrades', { periodInMinutes: CHECK_INTERVAL_MINUTES });
    }
  });
}

async function initialize() {
  const data = await chrome.storage.local.get(['knownTradeIds', 'currentUserId']);
  knownTradeIds = new Set(data.knownTradeIds || []);
  currentUserId = data.currentUserId || null;
  initialized = true;
}

async function saveKnownIds() {
  // Agrupa chaves por prefixo e mantém apenas as MAX_PER_TYPE mais recentes de cada tipo.
  // Isso garante que IDs de 'completed' nunca sejam removidos por overflow de 'outbound'/'seen'.
  const prefixes = ['inbound_', 'outbound_', 'completed_', 'counter_'];
  const buckets = { 'inbound_': [], 'outbound_': [], 'completed_': [], 'counter_': [] };

  knownTradeIds.forEach(key => {
    for (var p = 0; p < prefixes.length; p++) {
      if (key.startsWith(prefixes[p])) {
        buckets[prefixes[p]].push(key);
        return;
      }
    }
  });

  const trimmed = new Set();
  prefixes.forEach(function(prefix) {
    const arr = buckets[prefix];
    // Mantém os últimos MAX_PER_TYPE de cada bucket
    const keep = arr.length > MAX_PER_TYPE ? arr.slice(arr.length - MAX_PER_TYPE) : arr;
    keep.forEach(function(k) { trimmed.add(k); });
  });

  knownTradeIds = trimmed;
  await chrome.storage.local.set({ knownTradeIds: Array.from(knownTradeIds) });
}

// ─── Seed inicial: marca todas as trades existentes como conhecidas ────────────

async function seedKnownTrades() {
  const userId = await getCurrentUser();
  if (!userId) return;

  try {
    const [inbound, outbound, completed] = await Promise.all([
      fetch('https://trades.roblox.com/v1/trades/Inbound?sortOrder=Desc&limit=25', { credentials: 'include' }),
      fetch('https://trades.roblox.com/v1/trades/Outbound?sortOrder=Desc&limit=25', { credentials: 'include' }),
      fetch('https://trades.roblox.com/v1/trades/Completed?sortOrder=Desc&limit=25', { credentials: 'include' }),
    ]);

    if (inbound.ok) {
      const d = await inbound.json();
      (d.data || []).forEach(t => markTradeKnown(t.id, 'inbound'));
    }
    if (outbound.ok) {
      const d = await outbound.json();
      (d.data || []).forEach(t => markTradeKnown(t.id, 'outbound'));
    }
    if (completed.ok) {
      const d = await completed.json();
      (d.data || []).forEach(t => markTradeKnown(t.id, 'completed'));
    }

    await saveKnownIds();
    console.log('[RoCat] Seed concluído. ' + knownTradeIds.size + ' IDs marcados.');
  } catch (e) {
    console.error('[RoCat] Erro no seed:', e);
  }
}

function markTradeKnown(tradeId, type) {
  knownTradeIds.add(type + '_' + tradeId);
  // Marca 'counter_' quando o outbound é registrado, sinalizando que essa
  // trade foi enviada por nós — impede falso positivo de inbound (counter-offer).
  if (type === 'outbound') {
    knownTradeIds.add('counter_' + tradeId);
  }
}

function isTradeKnown(tradeId, type) {
  // completed: verifica APENAS a chave própria.
  // Não usa counter_ nem qualquer outra chave cruzada, garantindo que
  // trades completadas sempre notifiquem mesmo após longo uso da extensão.
  if (type === 'completed') {
    return knownTradeIds.has('completed_' + tradeId);
  }
  // inbound: além da chave própria, bloqueia se a trade foi enviada por nós
  // como counter-offer (aparece em ambos inbound e outbound ao mesmo tempo).
  if (type === 'inbound') {
    return knownTradeIds.has('inbound_' + tradeId) || knownTradeIds.has('counter_' + tradeId);
  }
  return knownTradeIds.has(type + '_' + tradeId);
}

// ─── Usuário atual ────────────────────────────────────────────────────────────

async function getCurrentUser() {
  if (currentUserId) return currentUserId;
  try {
    const res = await fetch('https://users.roblox.com/v1/users/authenticated', { credentials: 'include' });
    if (res.ok) {
      const data = await res.json();
      currentUserId = data.id;
      await chrome.storage.local.set({ currentUserId });
      return currentUserId;
    }
  } catch (e) {
    console.error('[RoCat] Erro ao obter usuário:', e);
  }
  return null;
}

// ─── Avatar ───────────────────────────────────────────────────────────────────

async function getAvatarDataUri(userId, isCircular) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(
        'https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=' + userId + '&size=150x150&format=Png&isCircular=' + isCircular
      );
      if (res.ok) {
        const data = await res.json();
        const entry = data.data && data.data[0];
        if (entry && entry.state === 'Pending' && attempt < 2) {
          await sleep(800);
          continue;
        }
        if (entry && entry.imageUrl) {
          return await fetchDataUri(entry.imageUrl);
        }
      }
    } catch (e) {
      console.error('[RoCat] Erro ao obter avatar:', e);
    }
    break;
  }
  return null;
}

async function fetchDataUri(url) {
  try {
    const res = await fetch(url);
    const blob = await res.blob();
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  } catch (e) {
    return null;
  }
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// ─── Rolimons: cache do mapa face→bundle e valores de itens ───────────────────

async function getRolimonsFaceMap() {
  if (rolimonsFaceMapCache) return rolimonsFaceMapCache;

  try {
    const stored = await chrome.storage.local.get(['rolimonsFaceMap', 'rolimonsFaceMapFetchedAt']);
    const isFresh = stored.rolimonsFaceMapFetchedAt && (Date.now() - stored.rolimonsFaceMapFetchedAt) < ROLIMONS_CACHE_TTL_MS;
    if (isFresh && stored.rolimonsFaceMap) {
      rolimonsFaceMapCache = stored.rolimonsFaceMap;
      console.log('[RoCat] Face map carregado do cache (fresco)');
      return rolimonsFaceMapCache;
    }
  } catch (e) {
    console.error('[RoCat] Erro ao ler cache do face map:', e);
  }

  try {
    console.log('[RoCat] Buscando face asset bundle map da Rolimons...');
    const res = await fetch(ROLIMONS_FACE_MAP_URL);
    if (res.ok) {
      const data = await res.json();
      if (data && data.success && data.face_asset_bundle_map) {
        rolimonsFaceMapCache = data.face_asset_bundle_map;
        await chrome.storage.local.set({
          rolimonsFaceMap: rolimonsFaceMapCache,
          rolimonsFaceMapFetchedAt: Date.now(),
        });
        console.log('[RoCat] Face map baixado com sucesso. Total de mapeamentos:', Object.keys(rolimonsFaceMapCache).length);
        return rolimonsFaceMapCache;
      }
    }
  } catch (e) {
    console.error('[RoCat] Erro ao buscar face asset bundle map da Rolimons:', e);
  }

  // Fallback: usa cache antigo (mesmo vencido) se a rede falhar, ou objeto vazio
  try {
    const stored = await chrome.storage.local.get(['rolimonsFaceMap']);
    rolimonsFaceMapCache = stored.rolimonsFaceMap || {};
    console.log('[RoCat] Usando cache antigo de face map (fallback)');
  } catch (e) {
    rolimonsFaceMapCache = {};
  }
  return rolimonsFaceMapCache;
}

async function getRolimonsItemValues() {
  if (rolimonsItemValuesCache) return rolimonsItemValuesCache;

  try {
    const stored = await chrome.storage.local.get(['rolimonsItemValues', 'rolimonsItemValuesFetchedAt']);
    const isFresh = stored.rolimonsItemValuesFetchedAt && (Date.now() - stored.rolimonsItemValuesFetchedAt) < ROLIMONS_CACHE_TTL_MS;
    if (isFresh && stored.rolimonsItemValues) {
      rolimonsItemValuesCache = stored.rolimonsItemValues;
      console.log('[RoCat] Item values carregados do cache (fresco)');
      return rolimonsItemValuesCache;
    }
  } catch (e) {
    console.error('[RoCat] Erro ao ler cache de valores da Rolimons:', e);
  }

  try {
    console.log('[RoCat] Buscando item details da Rolimons...');
    const res = await fetch(ROLIMONS_ITEM_DETAILS_URL);
    if (res.ok) {
      const data = await res.json();
      if (data && data.success && data.items) {
        // items[itemId] = [Name, Acronym, RAP, Value, ...]
        const rapMap = {};
        for (const itemId in data.items) {
          const entry = data.items[itemId];
          if (Array.isArray(entry) && typeof entry[2] === 'number') {
            rapMap[itemId] = entry[2];
          }
        }
        rolimonsItemValuesCache = rapMap;
        await chrome.storage.local.set({
          rolimonsItemValues: rolimonsItemValuesCache,
          rolimonsItemValuesFetchedAt: Date.now(),
        });
        console.log('[RoCat] Item values baixados com sucesso. Total de itens:', Object.keys(rolimonsItemValuesCache).length);
        return rolimonsItemValuesCache;
      }
    }
  } catch (e) {
    console.error('[RoCat] Erro ao buscar item details da Rolimons:', e);
  }

  try {
    const stored = await chrome.storage.local.get(['rolimonsItemValues']);
    rolimonsItemValuesCache = stored.rolimonsItemValues || {};
    console.log('[RoCat] Usando cache antigo de item values (fallback)');
  } catch (e) {
    rolimonsItemValuesCache = {};
  }
  return rolimonsItemValuesCache;
}

// Resolve o RAP de um userAsset, cobrindo o caso de "dynamic heads" (rostos),
// cujo assetId individual não carrega recentAveragePrice na Roblox. Nesses
// casos, mapeamos o faceAsset → bundle via Rolimons e usamos o RAP do bundle.
// 
// ✅ CORREÇÃO: Agora trata bundles e fallback robusto
async function resolveAssetValue(asset, faceMap, itemValues) {
  try {
    // 1. Tenta obter valor direto do Roblox
    const direct = asset && asset.recentAveragePrice;
    if (direct && direct > 0) {
      console.log('[RoCat] Asset ID ' + asset.assetId + ': RAP direto = ' + direct);
      return direct;
    }

    const assetId = asset && (asset.assetId != null ? String(asset.assetId) : null);
    if (!assetId) {
      console.log('[RoCat] Asset sem assetId válido');
      return 0;
    }

    // 2. Tenta mapear para bundle via faceMap (dynamic heads / faces)
    const bundleId = faceMap && faceMap[assetId];
    if (bundleId != null) {
      const rap = itemValues && itemValues[String(bundleId)];
      if (typeof rap === 'number' && rap > 0) {
        console.log('[RoCat] Asset ID ' + assetId + ' → Bundle ID ' + bundleId + ': RAP = ' + rap);
        return rap;
      }
      console.log('[RoCat] Asset ID ' + assetId + ' mapeou para bundle ' + bundleId + ', mas bundle não tem RAP válido');
    }

    // 3. Tenta obter valor do itemValues diretamente (bundles limiteds, itens normais)
    const directItemValue = itemValues && itemValues[assetId];
    if (typeof directItemValue === 'number' && directItemValue > 0) {
      console.log('[RoCat] Asset ID ' + assetId + ': encontrado em itemValues com RAP = ' + directItemValue);
      return directItemValue;
    }

    // 4. Fallback: tenta buscar da Rolimons em tempo real como último recurso
    // (mais lento, mas garante que bundles limiteds raros sejam detectados)
    console.log('[RoCat] Asset ID ' + assetId + ': tentando busca em tempo real na Rolimons...');
    const fallbackValue = await getRolimonsItemValueFallback(assetId);
    if (fallbackValue > 0) {
      console.log('[RoCat] Asset ID ' + assetId + ': encontrado em fallback com RAP = ' + fallbackValue);
      return fallbackValue;
    }

    console.log('[RoCat] Asset ID ' + assetId + ': nenhum valor encontrado, retornando 0');
    return 0;
  } catch (e) {
    // Nunca deixa a resolução de um único item derrubar o cálculo da trade inteira
    console.error('[RoCat] Erro ao resolver valor de asset ' + (asset && asset.assetId) + ':', e);
    return 0;
  }
}

// Fallback: tenta buscar o valor de um item específico diretamente da Rolimons
async function getRolimonsItemValueFallback(assetId) {
  try {
    // Tenta chamar a API da Rolimons com um parâmetro específico
    const res = await fetch(ROLIMONS_ITEM_DETAILS_URL);
    if (res.ok) {
      const data = await res.json();
      if (data && data.items && data.items[assetId]) {
        const entry = data.items[assetId];
        if (Array.isArray(entry) && typeof entry[2] === 'number') {
          return entry[2]; // RAP está no índice 2
        }
      }
    }
  } catch (e) {
    console.error('[RoCat] Erro no fallback de busca Rolimons para asset ' + assetId + ':', e);
  }
  return 0;
}

// ─── Detalhes da trade ────────────────────────────────────────────────────────

async function getTradeDetails(tradeId) {
  try {
    const res = await fetch('https://trades.roblox.com/v1/trades/' + tradeId, { credentials: 'include' });
    if (res.ok) return await res.json();
  } catch (e) {
    console.error('[RoCat] Erro ao obter detalhes da trade:', e);
  }
  return null;
}

// ─── Valor da oferta ──────────────────────────────────────────────────────────

async function formatOfferValue(offer) {
  const faceMap = await getRolimonsFaceMap();
  const itemValues = await getRolimonsItemValues();

  let value = 0;
  const assets = offer.userAssets || [];
  console.log('[RoCat] Calculando valor de oferta com ' + assets.length + ' items...');
  
  for (let i = 0; i < assets.length; i++) {
    const assetValue = await resolveAssetValue(assets[i], faceMap, itemValues);
    value += assetValue;
  }

  let result = value.toLocaleString('en-US');
  if (offer.robux > 0) result += ' + R$' + offer.robux.toLocaleString('en-US');
  
  console.log('[RoCat] Valor total da oferta: ' + result);
  return result;
}

// ─── Verificação principal ────────────────────────────────────────────────────

async function checkTrades() {
  console.log('[RoCat] ========== INICIANDO VERIFICAÇÃO DE TRADES ==========');
  
  // Sempre recarrega do storage: o service worker pode ter dormido e perdido
  // o estado em memória, causando notificações duplicadas de trades antigas.
  await initialize();

  const userId = await getCurrentUser();
  if (!userId) {
    console.log('[RoCat] Usuário não autenticado, abortando verificação');
    return;
  }

  try {
    const [inboundRes, outboundRes, completedRes] = await Promise.all([
      fetch('https://trades.roblox.com/v1/trades/Inbound?sortOrder=Desc&limit=10', { credentials: 'include' }),
      fetch('https://trades.roblox.com/v1/trades/Outbound?sortOrder=Desc&limit=10', { credentials: 'include' }),
      fetch('https://trades.roblox.com/v1/trades/Completed?sortOrder=Desc&limit=10', { credentials: 'include' }),
    ]);

    const inboundTrades   = inboundRes.ok   ? ((await inboundRes.json()).data   || []) : [];
    const outboundTrades  = outboundRes.ok  ? ((await outboundRes.json()).data  || []) : [];
    const completedTrades = completedRes.ok ? ((await completedRes.json()).data || []) : [];

    console.log('[RoCat] Trades obtidas - Inbound: ' + inboundTrades.length + ', Outbound: ' + outboundTrades.length + ', Completed: ' + completedTrades.length);

    const settings = await chrome.storage.local.get([
      'notifyInbound', 'notifyOutbound', 'notifyCompleted',
      'minimalistMode', 'narrationEnabled', 'circularAvatar'
    ]);
    const cfg = {
      notifyInbound:   settings.notifyInbound   !== undefined ? settings.notifyInbound   : true,
      notifyOutbound:  settings.notifyOutbound  !== undefined ? settings.notifyOutbound  : true,
      notifyCompleted: settings.notifyCompleted !== undefined ? settings.notifyCompleted : true,
      minimalist:      settings.minimalistMode  !== undefined ? settings.minimalistMode  : false,
      narration:       settings.narrationEnabled!== undefined ? settings.narrationEnabled: true,
      circular:        settings.circularAvatar  !== undefined ? settings.circularAvatar  : true,
    };

    // Outbound PRIMEIRO: a chave counter_ que ele marca impede que o inbound
    // notifique a mesma trade no mesmo ciclo (ex: counter-offer aparece nos dois)
    await processOutbound(outboundTrades, userId, cfg);
    await processInbound(inboundTrades, userId, cfg);
    await processCompleted(completedTrades, userId, cfg);

    await saveKnownIds();
    console.log('[RoCat] ========== FIM DA VERIFICAÇÃO ==========\n');
  } catch (e) {
    console.error('[RoCat] Erro ao verificar trades:', e);
  }
}

// ─── Processamento por tipo ───────────────────────────────────────────────────

async function processInbound(trades, userId, cfg) {
  console.log('[RoCat] Processando ' + trades.length + ' trades inbound...');
  
  for (var i = 0; i < trades.length; i++) {
    var trade = trades[i];
    var isNew = !isTradeKnown(trade.id, 'inbound');
    markTradeKnown(trade.id, 'inbound');

    if (!isNew) {
      console.log('[RoCat] Trade inbound ' + trade.id + ': já conhecida, ignorando');
      continue;
    }
    
    if (trade.status !== 'Open') {
      console.log('[RoCat] Trade inbound ' + trade.id + ': status ' + trade.status + ', ignorando');
      continue;
    }
    
    if (!cfg.notifyInbound) {
      console.log('[RoCat] Trade inbound ' + trade.id + ': notificações desabilitadas');
      continue;
    }

    try {
      console.log('[RoCat] Trade inbound ' + trade.id + ': NOVA! Obtendo detalhes...');
      var details = await getTradeDetails(trade.id);
      if (!details || !details.user || !details.offers) {
        console.log('[RoCat] Trade inbound ' + trade.id + ': falha ao obter detalhes');
        continue;
      }

      var partner = details.user;
      var partnerOffer = null, myOffer = null;
      for (var j = 0; j < details.offers.length; j++) {
        if (details.offers[j].user && details.offers[j].user.id === partner.id) partnerOffer = details.offers[j];
        if (details.offers[j].user && details.offers[j].user.id === userId) myOffer = details.offers[j];
      }
      if (!partnerOffer || !myOffer) {
        console.log('[RoCat] Trade inbound ' + trade.id + ': falha ao encontrar ofertas');
        continue;
      }

      if (cfg.narration) speakText('Trade Inbound');
      var icon = await getAvatarDataUri(partner.id, cfg.circular);

      if (cfg.minimalist) {
        await showNotification('Trade Notification', 'Trade received from ' + partner.displayName, 'inbound', icon, []);
      } else {
        var myValue = await formatOfferValue(myOffer);
        var theirValue = await formatOfferValue(partnerOffer);
        await showNotification('Trade inbound', 'From: ' + partner.displayName, 'inbound', icon, [
          { title: 'Partner',   message: partner.displayName },
          { title: 'Your RAP',  message: myValue },
          { title: 'Their RAP', message: theirValue },
        ]);
      }
      
      console.log('[RoCat] ✅ Notificação inbound enviada para trade ' + trade.id);
    } catch (e) {
      // Uma falha isolada (ex: item raro/dynamic head sem dados) não pode
      // impedir a notificação das demais trades deste ciclo.
      console.error('[RoCat] ❌ Erro ao processar trade inbound ' + trade.id + ':', e);
    }
  }
}

async function processOutbound(trades, userId, cfg) {
  console.log('[RoCat] Processando ' + trades.length + ' trades outbound...');
  
  for (var i = 0; i < trades.length; i++) {
    var trade = trades[i];
    var isNew = !isTradeKnown(trade.id, 'outbound');
    markTradeKnown(trade.id, 'outbound');

    if (!isNew) {
      console.log('[RoCat] Trade outbound ' + trade.id + ': já conhecida, ignorando');
      continue;
    }
    
    if (trade.status !== 'Open') {
      console.log('[RoCat] Trade outbound ' + trade.id + ': status ' + trade.status + ', ignorando');
      continue;
    }
    
    if (!cfg.notifyOutbound) {
      console.log('[RoCat] Trade outbound ' + trade.id + ': notificações desabilitadas');
      continue;
    }

    try {
      console.log('[RoCat] Trade outbound ' + trade.id + ': NOVA! Obtendo detalhes...');
      var details = await getTradeDetails(trade.id);
      if (!details || !details.user || !details.offers) {
        console.log('[RoCat] Trade outbound ' + trade.id + ': falha ao obter detalhes');
        continue;
      }

      var partner = details.user;
      var partnerOffer = null, myOffer = null;
      for (var j = 0; j < details.offers.length; j++) {
        if (details.offers[j].user && details.offers[j].user.id === partner.id) partnerOffer = details.offers[j];
        if (details.offers[j].user && details.offers[j].user.id === userId) myOffer = details.offers[j];
      }
      if (!partnerOffer || !myOffer) {
        console.log('[RoCat] Trade outbound ' + trade.id + ': falha ao encontrar ofertas');
        continue;
      }

      if (cfg.narration) speakText('Trade Outbound');
      var icon = await getAvatarDataUri(partner.id, cfg.circular);

      if (cfg.minimalist) {
        await showNotification('Trade Notification', 'Trade to ' + partner.displayName + ' has been sent', 'outbound', icon, []);
      } else {
        var myValue = await formatOfferValue(myOffer);
        var theirValue = await formatOfferValue(partnerOffer);
        await showNotification('Trade outbound', 'Partner: ' + partner.displayName, 'outbound', icon, [
          { title: 'Partner',   message: partner.displayName },
          { title: 'Your RAP',  message: myValue },
          { title: 'Their RAP', message: theirValue },
        ]);
      }
      
      console.log('[RoCat] ✅ Notificação outbound enviada para trade ' + trade.id);
    } catch (e) {
      console.error('[RoCat] ❌ Erro ao processar trade outbound ' + trade.id + ':', e);
    }
  }
}

async function processCompleted(trades, userId, cfg) {
  console.log('[RoCat] Processando ' + trades.length + ' trades completed...');
  
  for (var i = 0; i < trades.length; i++) {
    var trade = trades[i];
    var isNew = !isTradeKnown(trade.id, 'completed');
    markTradeKnown(trade.id, 'completed');

    if (!isNew) {
      console.log('[RoCat] Trade completed ' + trade.id + ': já conhecida, ignorando');
      continue;
    }
    
    if (trade.status !== 'Completed') {
      console.log('[RoCat] Trade completed ' + trade.id + ': status ' + trade.status + ', ignorando');
      continue;
    }
    
    if (!cfg.notifyCompleted) {
      console.log('[RoCat] Trade completed ' + trade.id + ': notificações desabilitadas');
      continue;
    }

    try {
      console.log('[RoCat] Trade completed ' + trade.id + ': NOVA! Obtendo detalhes...');
      var details = await getTradeDetails(trade.id);
      if (!details || !details.offers) {
        console.log('[RoCat] Trade completed ' + trade.id + ': falha ao obter detalhes');
        continue;
      }

      var myOffer = null, partnerOffer = null;
      for (var j = 0; j < details.offers.length; j++) {
        if (details.offers[j].user && details.offers[j].user.id === userId) myOffer = details.offers[j];
        else partnerOffer = details.offers[j];
      }
      if (!partnerOffer || !myOffer) {
        console.log('[RoCat] Trade completed ' + trade.id + ': falha ao encontrar ofertas');
        continue;
      }

      var partner = partnerOffer.user;
      if (cfg.narration) speakText('Trade completed');
      var icon = await getAvatarDataUri(partner.id, cfg.circular);

      if (cfg.minimalist) {
        await showNotification('Trade Notification', 'Trade with ' + partner.displayName + ' has been completed', 'completed', icon, []);
      } else {
        var myValue = await formatOfferValue(myOffer);
        var theirValue = await formatOfferValue(partnerOffer);
        await showNotification('Trade completed', 'Partner: ' + partner.displayName, 'completed', icon, [
          { title: 'Partner',   message: partner.displayName },
          { title: 'Your RAP',  message: myValue },
          { title: 'Their RAP', message: theirValue },
        ]);
      }
      
      console.log('[RoCat] ✅ Notificação completed enviada para trade ' + trade.id);
    } catch (e) {
      console.error('[RoCat] ❌ Erro ao processar trade completed ' + trade.id + ':', e);
    }
  }
}

// ─── Notificação ──────────────────────────────────────────────────────────────

function showNotification(title, message, type, iconUrl, items) {
  var options = {
    type: items.length > 0 ? 'list' : 'basic',
    iconUrl: iconUrl || 'icon128.png',
    title: title,
    message: message,
    priority: 2,
    isClickable: true,
  };
  if (items.length > 0) options.items = items;
  chrome.notifications.create('trade-notifier-' + type + '-' + Date.now(), options);
}

// ─── Narração ─────────────────────────────────────────────────────────────────

async function speakText(text) {
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['AUDIO_PLAYBACK'],
      justification: 'Narração de notificações de trade',
    });
  } catch (_) {}
  chrome.runtime.sendMessage({ action: 'speak', text: text }).catch(function() {});
}

chrome.runtime.onMessage.addListener(function(message) {
  if (message.action === 'speak') {
    var utterance = new SpeechSynthesisUtterance(message.text);
    utterance.lang = 'pt-BR';
    utterance.rate = 1.0;
    utterance.pitch = 1.0;
    utterance.volume = 1.0;
    var voices = speechSynthesis.getVoices();
    var voice = null;
    for (var i = 0; i < voices.length; i++) {
      if (voices[i].name.includes('Google') && voices[i].lang.startsWith('pt')) { voice = voices[i]; break; }
    }
    if (!voice) {
      for (var i = 0; i < voices.length; i++) {
        if (voices[i].lang.startsWith('pt')) { voice = voices[i]; break; }
      }
    }
    if (voice) utterance.voice = voice;
    speechSynthesis.speak(utterance);
  }
});

// ─── Clique na notificação ────────────────────────────────────────────────────

chrome.notifications.onClicked.addListener(function(id) {
  var url = 'https://www.roblox.com/trades';
  if (id.includes('completed')) url += '?tab=Completed';
  else if (id.includes('outbound')) url += '?tab=Outbound';
  else if (id.includes('inbound')) url += '?tab=Inbound';
  chrome.tabs.create({ url: url });
});

chrome.notifications.onButtonClicked.addListener(function(id, idx) {
  if (idx === 0) chrome.notifications.clear(id);
});
