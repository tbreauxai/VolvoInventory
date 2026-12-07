import * as cheerio from 'cheerio';
import {
  absoluteUrl,
  firstValue,
  formatMoney,
  getPath,
  normalizeStatusKey,
  normalizeWhitespace,
  parseInteger,
  parseMoney,
} from './util.js';

export const CANONICAL_FIELDS = [
  'vin',
  'stock',
  'year',
  'make',
  'model',
  'trim',
  'title',
  'bodyStyle',
  'driveline',
  'exteriorColor',
  'interiorColor',
  'mileage',
  'msrp',
  'price',
  'savings',
  'fees',
  'offers',
  'conditionalOffers',
  'status',
  'condition',
  'detailUrl',
  'imageUrl',
];

const DEFAULT_TITLE_PARSE = {
  conditionPrefixes: ['Certified Pre-Owned', 'Pre-Owned', 'Certified', 'Used', 'New'],
};

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileRegex(pattern) {
  let source = String(pattern);
  let flags = '';
  if (source.startsWith('(?i)')) {
    source = source.slice(4);
    flags = 'i';
  }
  return new RegExp(source, flags);
}

function applyRegex(value, pattern) {
  if (!pattern || value == null) return value;
  try {
    const match = compileRegex(pattern).exec(String(value));
    if (!match) return null;
    return match[1] ?? match[0];
  } catch {
    return value;
  }
}

function findNodes($, $scope, selector) {
  const found = $scope.find(selector);
  if (typeof $scope.is === 'function' && $scope.is(selector)) return found.add($scope);
  return found;
}

function readSpec($, $scope, spec) {
  if (!spec) return null;
  for (const selector of spec.selectors || []) {
    const nodes = findNodes($, $scope, selector);
    for (const node of nodes.toArray()) {
      const $node = $(node);
      for (const attr of spec.attrs || []) {
        const attrValue = $node.attr(attr);
        if (attrValue && String(attrValue).trim()) {
          return { raw: String(attrValue).trim(), text: normalizeWhitespace($node.text()), selector, attr };
        }
      }
      const text = normalizeWhitespace($node.text());
      if (text) return { raw: text, text, selector, attr: null };
    }
  }
  return null;
}

function readTextField($, $scope, spec) {
  const hit = readSpec($, $scope, spec);
  if (!hit) return null;
  return applyRegex(hit.raw, spec.regex);
}

function readNumberField($, $scope, spec, parser) {
  const raw = readTextField($, $scope, spec);
  return raw == null ? null : parser(raw);
}

function readAttrFrom($, $scope, selectors, attrs) {
  for (const selector of selectors || []) {
    const nodes = findNodes($, $scope, selector);
    for (const node of nodes.toArray()) {
      for (const attr of attrs || []) {
        const value = $(node).attr(attr);
        if (value && String(value).trim()) return String(value).trim();
      }
    }
  }
  return null;
}

function readTextFrom($, $scope, selectors) {
  for (const selector of selectors || []) {
    const nodes = findNodes($, $scope, selector);
    for (const node of nodes.toArray()) {
      const text = normalizeWhitespace($(node).text());
      if (text) return text;
    }
  }
  return null;
}

export function normalizeStatusValue(raw, config) {
  const key = normalizeStatusKey(raw);
  if (!key) return null;
  const labels = config.changes.statusLabels || {};
  return labels[key] || labels[key.replace(/[\s-]+/g, '_')] || null;
}

const LOANER_BADGE_PATTERN =
  /\b(?:service\s+loaner|retired\s+loaner|loaner|demo(?:nstrator)?|courtesy(?:\s+vehicle)?)\b/i;

function hasLoanerBadgeText(htmlFragment) {
  if (!htmlFragment) return false;
  const cleaned = decodeEntities(
    String(htmlFragment)
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  );
  return LOANER_BADGE_PATTERN.test(cleaned);
}

function hasLoanerAttribute(htmlFragment) {
  if (!htmlFragment) return false;
  return (
    /\b(?:data-(?:badge|status|type|condition|label|category)|alt|title|aria-label)=["'][^"']*(?:loaner|demo|courtesy)[^"']*["']/i.test(
      htmlFragment,
    ) || /"(?:isLoaner|isDemo|loaner|demo)"\s*:\s*true\b/i.test(htmlFragment)
  );
}

function isLoanerPageUrl(pageUrl) {
  return /[?&](?:bodyType|status)=loaner\b/i.test(String(pageUrl || ''));
}

function hasEmbeddedLoanerHint(item, lists) {
  if (!item || typeof item !== 'object') return false;
  if (item.isLoaner === true || item.isDemo === true || item.loaner === true || item.demo === true) {
    return true;
  }
  const fields = [
    item.condition,
    item.status,
    item.type,
    item.inventoryType,
    item.vehicleType,
    item.vehicleStatus,
    item.category,
    item.categories,
    item.badge,
    item.badges,
    item.tags,
    item.labels,
    item.callout,
    item.callouts,
    item.specials,
  ];
  for (const val of fields) {
    if (val == null) continue;
    const text = Array.isArray(val)
      ? val.map((v) => (typeof v === 'object' ? JSON.stringify(v) : String(v))).join(' ')
      : typeof val === 'object'
        ? JSON.stringify(val)
        : String(val);
    if (LOANER_BADGE_PATTERN.test(text)) return true;
  }
  for (const map of Object.values(lists || {})) {
    for (const [k, v] of Object.entries(map || {})) {
      if (v != null && LOANER_BADGE_PATTERN.test(`${k} ${v}`)) return true;
    }
  }
  return false;
}

function normalizeCondition(raw) {
  const key = normalizeStatusKey(raw);
  if (!key) return null;
  if (key.includes('loaner') || key.includes('demo') || key.includes('courtesy')) return 'Loaner';
  if (key.includes('certified') || key === 'cpo') return 'Certified';
  if (key.includes('new')) return 'New';
  if (key.includes('used') || key.includes('preowned') || key === 'pre-owned') return 'Used';
  return null;
}

function stringOrNull(value) {
  if (value == null) return null;
  if (Array.isArray(value)) {
    const joined = value.filter(Boolean).join(' ').trim();
    return joined || null;
  }
  if (typeof value === 'object') return null;
  const text = String(value).trim();
  return text || null;
}

export function parseTitleFields(title, config) {
  const cfg = { ...DEFAULT_TITLE_PARSE, ...(config.extraction?.titleParse || {}) };
  let text = normalizeWhitespace(title);
  if (!text) return { year: null, make: null, model: null, trim: null };

  for (const prefix of cfg.conditionPrefixes || []) {
    text = text.replace(new RegExp(`^${escapeRegex(prefix)}\\b\\s*`, 'i'), '');
  }

  const yearMatch = text.match(/\b(19|20)\d{2}\b/);
  const year = yearMatch ? Number(yearMatch[0]) : null;
  let rest = yearMatch ? text.slice(yearMatch.index + yearMatch[0].length) : text;

  const tokens = rest
    .replace(/^[\s,|/–-]+/, '')
    .split(/\s+/)
    .filter(Boolean);

  if (!tokens.length) return { year, make: null, model: null, trim: null };

  const make = tokens[0] || null;
  const model = tokens[1] || null;
  let trim = tokens.slice(2).join(' ');
  trim = trim.replace(/\b(AWD|FWD|RWD|4WD|AWD\/4WD)\b\s*$/i, '').trim() || null;

  return { year, make, model, trim };
}

export function pickPriceEntry(entries, priceConfig) {
  if (!Array.isArray(entries) || !entries.length) return null;
  const labelMatches = (entry) =>
    (priceConfig.displayLabelMatches || []).some(
      (label) => String(entry[priceConfig.labelKey]).toLowerCase() === String(label).toLowerCase(),
    );
  const typeMatches = (entry) =>
    (priceConfig.displayTypeMatches || []).includes(String(entry[priceConfig.typeKey]));

  const scored = entries
    .map((entry, index) => {
      let score = 0;
      // A price the site marks final always beats a generated "Price" total. Dealer.com sites
      // disagree on the label (Giles Price, Bergeron Price), so isFinalPrice is the stable signal.
      if (entry.isFinalPrice) score += 12;
      if (typeMatches(entry)) score += 4;
      if (labelMatches(entry)) score += 2;
      if (typeMatches(entry) && labelMatches(entry)) score += 2;
      return { entry, score, index };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index);

  return scored.length ? scored[0].entry : null;
}

function findPriceEntries(entries, priceConfig, labelMatches) {
  if (!Array.isArray(entries)) return null;
  return (
    entries.find((entry) =>
      labelMatches.some(
        (label) => String(entry[priceConfig.labelKey]).toLowerCase() === String(label).toLowerCase(),
      ),
    ) || null
  );
}

function sumPriceEntries(entries, predicate, valueKey) {
  if (!Array.isArray(entries) || !entries.length) return null;
  let total = 0;
  let matched = 0;
  for (const entry of entries) {
    if (!entry || !predicate(entry)) continue;
    const amount = parseMoney(entry[valueKey]);
    if (amount == null) continue;
    total += amount;
    matched += 1;
  }
  return matched > 0 ? total : null;
}

function extractPriceFields(source, priceConfig) {
  const entries = getPath(source, priceConfig.listPath);
  let priceText = null;
  let msrpText = null;
  let savingsText = null;
  let savingsSum = null;
  let fees = null;
  let offers = null;
  let conditionalOffers = null;

  if (Array.isArray(entries)) {
    const priceEntry = pickPriceEntry(entries, priceConfig);
    if (priceEntry) priceText = priceEntry[priceConfig.valueKey];
    const msrpEntry = findPriceEntries(entries, priceConfig, priceConfig.msrpLabelMatches || []);
    if (msrpEntry) msrpText = msrpEntry[priceConfig.valueKey];

    const savingsLabels = (priceConfig.savingsLabelMatches || []).map((l) => String(l).toLowerCase());
    const isSavingsEntry = (entry) =>
      entry.isDiscount === true ||
      String(entry[priceConfig.typeKey] || '') === '-' ||
      savingsLabels.includes(String(entry[priceConfig.labelKey] || '').toLowerCase());
    const savingsEntry = entries.find(isSavingsEntry) || null;
    if (savingsEntry) savingsText = savingsEntry[priceConfig.valueKey];
    savingsSum = sumPriceEntries(entries, isSavingsEntry, priceConfig.valueKey);

    const feesLabels = (priceConfig.feesLabelMatches || ['Doc & Processing Fees', 'Doc Fee', 'Dealer Fees']).map((l) =>
      String(l).toLowerCase(),
    );
    fees = sumPriceEntries(
      entries,
      (entry) =>
        String(entry[priceConfig.typeClassKey] || '') === 'totalFees' ||
        feesLabels.includes(String(entry[priceConfig.labelKey] || '').toLowerCase()),
      priceConfig.valueKey,
    );
    offers = sumPriceEntries(
      entries,
      (entry) => String(entry[priceConfig.typeKey] || '') === 'SICI',
      priceConfig.valueKey,
    );
    conditionalOffers = sumPriceEntries(
      entries,
      (entry) => String(entry[priceConfig.typeKey] || '') === 'SICCI',
      priceConfig.valueKey,
    );
  }

  if (priceText == null) {
    const fallback = firstValue(source, priceConfig.fallbackPricePaths || []);
    if (fallback != null) priceText = fallback;
  }
  const msrpFromLabel = msrpText != null;
  if (msrpText == null) {
    const fallback = firstValue(source, priceConfig.fallbackMsrpPaths || []);
    if (fallback != null) msrpText = fallback;
  }

  const price = parseMoney(priceText);
  const savings = savingsSum ?? parseMoney(savingsText);
  let msrp = parseMoney(msrpText);
  // A fallback path (Dealer.com's retailPrice feeds both price and MSRP) can hand back the very
  // figure the sale price came from; that is not a list price. Only a label the site printed as
  // MSRP is kept when it does not sit above the asking price.
  if (msrp != null && price != null && msrp <= price && !msrpFromLabel) msrp = null;
  if (msrp == null && price != null && savings != null && savings > 0) {
    msrp = price + savings;
  }

  return {
    price,
    priceText: stringOrNull(priceText),
    msrp,
    msrpText: msrp != null ? stringOrNull(msrpText) || formatMoney(msrp) : null,
    savings,
    savingsText: savings != null ? formatMoney(savings) : stringOrNull(savingsText),
    fees,
    offers,
    conditionalOffers,
  };
}

function parseAssignedJson(text, marker) {
  const anchor = marker.assignmentContains || marker.scriptContains;
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const anchorIndex = text.indexOf(anchor, searchFrom);
    if (anchorIndex < 0) return null;
    const rest = text.slice(anchorIndex);
    const match = /=\s*([{[])/.exec(rest);
    if (match) {
      const start = anchorIndex + match.index + match[0].length - 1;
      const json = readBalancedJson(text, start);
      if (json) {
        try {
          const parsed = JSON.parse(json);
          if (!marker.arrayPath || Array.isArray(getPath(parsed, marker.arrayPath))) return parsed;
        } catch {
          // try the next assignment occurrence
        }
      }
    }
    searchFrom = anchorIndex + anchor.length;
  }
  return null;
}

function readBalancedJson(text, start) {
  const open = text[start];
  const close = open === '{' ? '}' : open === '[' ? ']' : null;
  if (!close) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === open) depth += 1;
    else if (char === close) {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function lookupListValues(item, lookup) {
  const list = getPath(item, lookup.path);
  const out = {};
  if (!Array.isArray(list)) return out;
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const name = String(entry[lookup.nameKey] ?? '').trim();
    if (!name) continue;
    const value = entry[lookup.valueKey];
    if (value == null || value === '') continue;
    if (out[name] == null) out[name] = value;
  }
  return out;
}

function mapEmbeddedVehicle(item, marker, baseUrl, config) {
  const cfg = config.extraction.embedded;
  const direct = {};
  for (const [field, paths] of Object.entries(cfg.fields)) {
    direct[field] = firstValue(item, paths);
  }

  const lists = {};
  for (const lookup of cfg.listLookups || []) {
    lists[lookup.name] = lookupListValues(item, lookup);
    for (const [field, names] of Object.entries(lookup.keys || {})) {
      if (direct[field]) continue;
      for (const name of names) {
        if (lists[lookup.name][name] != null) {
          direct[field] = lists[lookup.name][name];
          break;
        }
      }
    }
  }

  const price = extractPriceFields(item, cfg.price);
  const title = stringOrNull(direct.title) || stringOrNull(item.title);
  const year = parseInteger(direct.year);
  const make = stringOrNull(direct.make);
  const model = stringOrNull(direct.model);

  return {
    vin: direct.vin,
    stock: stringOrNull(direct.stock),
    year,
    make,
    model,
    trim: stringOrNull(direct.trim),
    title,
    bodyStyle: stringOrNull(direct.bodyStyle),
    driveline: stringOrNull(direct.driveline),
    exteriorColor: stringOrNull(direct.exteriorColor),
    interiorColor: stringOrNull(direct.interiorColor),
    mileage: parseInteger(direct.mileage),
    msrp: price.msrp,
    msrpText: price.msrpText,
    price: price.price,
    priceText: price.priceText,
    savings: price.savings,
    savingsText: price.savingsText,
    fees: price.fees,
    offers: price.offers,
    conditionalOffers: price.conditionalOffers,
    statusRaw: direct.statusRaw,
    condition: hasEmbeddedLoanerHint(item, lists) ? 'Loaner' : direct.condition,
    detailUrl: absoluteUrl(direct.detailUrl, baseUrl),
    imageUrl: absoluteUrl(direct.imageUrl, baseUrl),
    extractionLayer: 'embedded',
    extractionMeta: { marker: marker.name },
  };
}

function extractEmbedded($, html, pageUrl, config) {
  const cfg = config.extraction.embedded;
  const scripts = [];
  $(cfg.scriptSelector).each((_, el) => {
    const text = $(el).text();
    if (text) scripts.push(text);
  });

  for (const marker of cfg.markers) {
    for (const script of scripts) {
      if (!script.includes(marker.scriptContains)) continue;
      const data = parseAssignedJson(script, marker);
      if (!data) continue;
      const list = getPath(data, marker.arrayPath);
      if (!Array.isArray(list) || list.length === 0) continue;

      const pageInfo = {
        totalCount: parseInteger(getPath(data, marker.totalCountPath)),
        pageStart: parseInteger(getPath(data, marker.pageStartPath)),
        pageSize: parseInteger(getPath(data, marker.pageSizePath)),
      };

      return {
        vehicles: list.map((item) => mapEmbeddedVehicle(item, marker, pageUrl, config)),
        pageInfo,
        used: [{ marker: marker.name, items: list.length }],
        errors: [],
      };
    }
  }

  return { vehicles: [], pageInfo: null, used: [], errors: ['no embedded inventory JSON found'] };
}

function lastPathSegment(value) {
  if (!value) return null;
  const text = String(value);
  const slash = text.lastIndexOf('/');
  return slash >= 0 ? text.slice(slash + 1) : text;
}

function looksLikeVehicleNode(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
  if (node.vehicleIdentificationNumber) return true;
  const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
  return types.some((type) => type === 'Car' || type === 'Vehicle' || type === 'MotorizedVehicle');
}

function unwrapJsonLdItem(item) {
  if (item && typeof item === 'object' && item.item && typeof item.item === 'object') return item.item;
  return item;
}

function collectJsonLdVehicles(doc, cfg) {
  const found = [];
  const seen = new Set();

  const push = (node) => {
    const vehicle = unwrapJsonLdItem(node);
    if (!vehicle || typeof vehicle !== 'object') return;
    const key = vehicle.vehicleIdentificationNumber || vehicle.url || JSON.stringify(vehicle).slice(0, 120);
    if (seen.has(key)) return;
    seen.add(key);
    found.push(vehicle);
  };

  for (const path of cfg.itemPaths || []) {
    const value = getPath(doc, path);
    if (Array.isArray(value)) value.forEach(push);
  }

  if (cfg.scanForVehicleObjects) {
    const walk = (node, depth) => {
      if (!node || typeof node !== 'object' || depth > 8) return;
      if (Array.isArray(node)) {
        for (const child of node) walk(child, depth + 1);
        return;
      }
      if (looksLikeVehicleNode(node)) {
        push(node);
        return;
      }
      for (const value of Object.values(node)) walk(value, depth + 1);
    };
    walk(doc, 0);
  }

  return found;
}

// schema.org images come as a URL, an ImageObject, or an array of either.
function jsonLdImage(item, direct) {
  if (direct.imageUrl) return direct.imageUrl;
  const image = Array.isArray(item.image) ? item.image[0] : item.image;
  if (image && typeof image === 'object') return image.contentUrl || image.url || null;
  return image;
}

function colorOrNull(value) {
  const text = stringOrNull(value);
  return text && !/^n\/?a$/i.test(text) ? text : null;
}

function mapJsonLdVehicle(item, pageUrl, config) {
  const cfg = config.extraction.jsonld;
  const offers = Array.isArray(item.offers) ? item.offers[0] : item.offers || {};
  const direct = {};
  for (const [field, paths] of Object.entries(cfg.fields)) {
    direct[field] = firstValue(item, paths);
  }

  if (direct.price == null && offers.price != null) direct.price = offers.price;
  if (direct.msrp == null && offers.highPrice != null) direct.msrp = offers.highPrice;
  // Baton Rouge mirrors offers.price into highPrice. An MSRP only exists when the high price is
  // strictly above the asking price, otherwise it would be reported as a $0 discount.
  const ldPrice = parseMoney(direct.price);
  const ldMsrp = parseMoney(direct.msrp);
  if (ldMsrp != null && (ldPrice == null || ldMsrp <= ldPrice)) direct.msrp = null;
  if (direct.availability == null && offers.availability != null) direct.availability = offers.availability;

  const driveSegment = lastPathSegment(direct.driveRaw);
  const driveline = cfg.driveMap?.[driveSegment] || driveSegment;
  const conditionSegment = lastPathSegment(direct.condition);
  const condition = cfg.conditionMap?.[conditionSegment] || direct.condition;
  const vin = stringOrNull(direct.vin);
  let stock = stringOrNull(direct.stock);
  if (stock && vin && stock.toUpperCase() === vin.toUpperCase()) stock = null;

  const mileageValue =
    typeof direct.mileage === 'object' && direct.mileage !== null
      ? direct.mileage.value
      : direct.mileage;

  return {
    vin,
    stock,
    year: parseInteger(direct.year),
    make: stringOrNull(direct.make),
    model: stringOrNull(direct.model),
    trim: null,
    title: stringOrNull(direct.title),
    bodyStyle: stringOrNull(direct.bodyStyle),
    driveline: driveline || null,
    exteriorColor: colorOrNull(direct.exteriorColor),
    interiorColor: colorOrNull(direct.interiorColor),
    mileage: parseInteger(mileageValue),
    msrp: parseMoney(direct.msrp),
    msrpText: stringOrNull(direct.msrp),
    price: parseMoney(direct.price),
    priceText: stringOrNull(direct.price),
    savings: null,
    savingsText: null,
    statusRaw: direct.availability,
    condition,
    detailUrl: absoluteUrl(direct.detailUrl, pageUrl),
    imageUrl: absoluteUrl(jsonLdImage(item, direct), pageUrl),
    extractionLayer: 'jsonld',
    extractionMeta: {},
  };
}

function extractJsonLd($, html, pageUrl, config) {
  const cfg = config.extraction.jsonld;
  const vehicles = [];
  const errors = [];
  let blocks = 0;

  $(cfg.scriptSelector).each((_, el) => {
    const text = normalizeWhitespace($(el).text());
    if (!text) return;
    blocks += 1;
    let parsed;
    try {
      parsed = JSON.parse(text.replace(/^<!--/, '').replace(/-->$/, ''));
    } catch (error) {
      errors.push(`JSON-LD parse error: ${error.message}`);
      return;
    }
    for (const item of collectJsonLdVehicles(parsed, cfg)) {
      vehicles.push(mapJsonLdVehicle(item, pageUrl, config));
    }
  });

  return { vehicles, pageInfo: null, used: [{ blocks }], errors };
}

function mapDataAttributeVehicle($, $card, cfg, pageUrl, config) {
  const record = {};

  for (const attr of cfg.vinAttrs || []) {
    const value = $card.attr(attr);
    if (value) {
      record.vin = value;
      break;
    }
  }

  let payload = null;
  if (cfg.jsonAttr) {
    const raw = $card.attr(cfg.jsonAttr);
    if (raw) {
      try {
        payload = JSON.parse(raw);
      } catch {
        payload = null;
      }
    }
  }

  if (payload) {
    for (const [field, paths] of Object.entries(cfg.jsonFields || {})) {
      const value = firstValue(payload, paths);
      if (value != null && value !== '') record[field] = value;
    }
  }

  for (const [field, attrs] of Object.entries(cfg.attributes || {})) {
    if (record[field] != null) continue;
    for (const attr of attrs) {
      const value = $card.attr(attr);
      if (value && String(value).trim()) {
        record[field] = String(value).trim();
        break;
      }
    }
  }

  if (!record.title) record.title = readTextFrom($, $card, cfg.titleSelectors);
  if (!record.detailUrl) {
    record.detailUrl = readAttrFrom($, $card, cfg.linkSelectors, ['href']);
  }
  if (!record.imageUrl) {
    record.imageUrl = readAttrFrom($, $card, cfg.imageSelectors, ['src', 'data-src']);
  }

  const priceText = record.price;
  const msrpText = record.msrp;
  const savingsText = record.savings;
  const mileageText = record.mileage;

  return {
    ...record,
    price: parseMoney(priceText),
    priceText: stringOrNull(priceText),
    msrp: parseMoney(msrpText),
    msrpText: stringOrNull(msrpText),
    savings: parseMoney(savingsText),
    savingsText: stringOrNull(savingsText),
    mileage: parseInteger(mileageText),
    year: parseInteger(record.year),
    detailUrl: absoluteUrl(record.detailUrl, pageUrl),
    imageUrl: absoluteUrl(record.imageUrl, pageUrl),
    extractionLayer: 'dataAttributes',
    extractionMeta: {},
  };
}

function extractDataAttributes($, html, pageUrl, config) {
  const cfg = config.extraction.dataAttributes;
  const vehicles = [];
  const selector = cfg.cardSelectors.join(', ');
  $(selector).each((_, card) => {
    vehicles.push(mapDataAttributeVehicle($, $(card), cfg, pageUrl, config));
  });
  return { vehicles, pageInfo: null, used: [{ cardSelector: selector, cards: vehicles.length }], errors: [] };
}

function statusFromText(text, config) {
  for (const pattern of config.extraction.dom.statusPatterns || []) {
    try {
      if (compileRegex(pattern.regex).test(text)) return pattern.status;
    } catch {
      // ignore a bad pattern
    }
  }
  return null;
}

function mapDomVehicle($, $card, cfg, pageUrl, config) {
  const cardText = normalizeWhitespace($card.text());
  const vinHit = readSpec($, $card, cfg.vin);
  const vin = vinHit ? applyRegex(vinHit.raw, cfg.vin.regex) : null;

  const record = {
    vin,
    stock: readTextField($, $card, cfg.fields.stock),
    year: readNumberField($, $card, cfg.fields.year, parseInteger),
    trim: readTextField($, $card, cfg.fields.trim),
    bodyStyle: readTextField($, $card, cfg.fields.bodyStyle),
    driveline: readTextField($, $card, cfg.fields.driveline),
    exteriorColor: readTextField($, $card, cfg.fields.exteriorColor),
    interiorColor: readTextField($, $card, cfg.fields.interiorColor),
    mileage: readNumberField($, $card, cfg.fields.mileage, parseInteger),
    msrp: readNumberField($, $card, cfg.fields.msrp, parseMoney),
    price: readNumberField($, $card, cfg.fields.price, parseMoney),
    savings: readNumberField($, $card, cfg.fields.savings, parseMoney),
    title: readTextFrom($, $card, cfg.fields.title?.selectors),
    detailUrl: readAttrFrom($, $card, cfg.link.selectors, cfg.link.attrs),
    imageUrl: readAttrFrom($, $card, cfg.image.selectors, cfg.image.attrs),
    extractionLayer: 'dom',
    extractionMeta: {},
  };

  record.statusRaw =
    readTextField($, $card, cfg.fields.status) || statusFromText(cardText, config) || null;

  return {
    ...record,
    detailUrl: absoluteUrl(record.detailUrl, pageUrl),
    imageUrl: absoluteUrl(record.imageUrl, pageUrl),
  };
}

function extractDom($, html, pageUrl, config) {
  const cfg = config.extraction.dom;
  const vehicles = [];
  const selector = cfg.cardSelectors.join(', ');
  $(selector).each((_, card) => {
    vehicles.push(mapDomVehicle($, $(card), cfg, pageUrl, config));
  });
  return { vehicles, pageInfo: null, used: [{ cardSelector: selector, cards: vehicles.length }], errors: [] };
}

function finalizeVehicle(record, pageUrl, config, warnings) {
  const vin = record.vin ? String(record.vin).toUpperCase().replace(/[^A-Z0-9]/g, '') : null;
  const vinPattern = new RegExp(config.changes.vinPattern);
  if (!vin) {
    warnings.missingVin += 1;
    return null;
  }
  if (!vinPattern.test(vin)) {
    warnings.invalidVin += 1;
    return null;
  }

  const out = {
    ...record,
    vin,
    stock: stringOrNull(record.stock),
    year: parseInteger(record.year),
    make: stringOrNull(record.make),
    model: stringOrNull(record.model),
    trim: stringOrNull(record.trim),
    title: stringOrNull(record.title),
    bodyStyle: stringOrNull(record.bodyStyle),
    driveline: stringOrNull(record.driveline),
    exteriorColor: stringOrNull(record.exteriorColor),
    interiorColor: stringOrNull(record.interiorColor),
    mileage: parseInteger(record.mileage),
    msrp: parseMoney(record.msrp),
    msrpText: stringOrNull(record.msrpText),
    price: parseMoney(record.price),
    priceText: stringOrNull(record.priceText),
    savings: parseMoney(record.savings),
    savingsText: stringOrNull(record.savingsText),
    fees: parseMoney(record.fees),
    offers: parseMoney(record.offers),
    conditionalOffers: parseMoney(record.conditionalOffers),
    detailUrl: absoluteUrl(record.detailUrl, pageUrl),
    imageUrl: absoluteUrl(record.imageUrl, pageUrl),
    condition: normalizeCondition(record.condition),
    status: normalizeStatusValue(record.statusRaw, config) || normalizeStatusValue(record.status, config),
    extractionLayer: record.extractionLayer || null,
    extractionMeta: record.extractionMeta || {},
  };

  if (out.status === 'Removed') return null;

  if ((!out.make || !out.model) && out.title) {
    const parsed = parseTitleFields(out.title, config);
    out.year ??= parsed.year;
    out.make ??= parsed.make;
    out.model ??= parsed.model;
    out.trim ??= parsed.trim;
  }
  if (!out.trim && out.title) {
    out.trim = parseTitleFields(out.title, config).trim;
  }
  if (!out.title) {
    out.title = [out.year, out.make, out.model, out.trim].filter(Boolean).join(' ').trim() || out.vin;
  }
  if ((!out.priceText || /^\d+(?:\.\d+)?$/.test(out.priceText)) && out.price != null) {
    out.priceText = formatMoney(out.price);
  }
  if ((!out.msrpText || /^\d+(?:\.\d+)?$/.test(out.msrpText)) && out.msrp != null) {
    out.msrpText = formatMoney(out.msrp);
  }
  if ((!out.savingsText || /^\d+(?:\.\d+)?$/.test(out.savingsText)) && out.savings != null) {
    out.savingsText = formatMoney(out.savings);
  }

  out.price ??= null;
  out.status ??= null;
  return out;
}

function filterNextUrls(candidates, pageUrl, config, pageInfo) {
  const base = new URL(pageUrl);
  const urls = [];
  const seen = new Set();
  const pagination = config.crawl.pagination || {};
  const currentStart = Number.isFinite(pageInfo?.pageStart) ? pageInfo.pageStart : 0;

  for (const href of candidates) {
    const resolved = absoluteUrl(href, pageUrl);
    if (!resolved || seen.has(resolved)) continue;
    let url;
    try {
      url = new URL(resolved);
    } catch {
      continue;
    }
    if (url.hostname !== base.hostname) continue;
    if (!config.crawl.allowedPathPrefixes.some((prefix) => url.pathname.startsWith(prefix))) continue;
    if (resolved === pageUrl) continue;
    const rawStart = url.searchParams.get(pagination.param);
    const start = rawStart == null ? null : Number(rawStart);
    if (Number.isFinite(start) && start <= currentStart) continue;
    seen.add(resolved);
    urls.push({ url: resolved, start });
  }

  return urls
    .sort((a, b) => {
      const aStart = Number.isFinite(a.start) ? a.start : Number.MAX_SAFE_INTEGER;
      const bStart = Number.isFinite(b.start) ? b.start : Number.MAX_SAFE_INTEGER;
      return aStart - bStart;
    })
    .map((entry) => entry.url);
}

function extractNextUrls($, pageUrl, config, pageInfo) {
  const pagination = config.crawl.pagination || {};
  const candidates = [];
  for (const selector of pagination.nextCandidates || []) {
    $(selector).each((_, el) => {
      const href = $(el).attr('href') || $(el).attr('data-href');
      if (href) candidates.push(href);
    });
  }
  return filterNextUrls(candidates, pageUrl, config, pageInfo);
}

function extractNextUrlsFast(html, pageUrl, config, pageInfo) {
  const param = escapeRegex(config.crawl.pagination?.param || 'start');
  const candidates = [];
  const relNext = /<(?:link|a)\b[^>]*\brel=["']?next["']?[^>]*>/gi;
  for (const match of html.matchAll(relNext)) {
    const href = /\b(?:data-)?href=["']([^"']+)["']/i.exec(match[0]);
    if (href) candidates.push(href[1]);
  }
  const startLinks = new RegExp(`<a\\b[^>]*\\bhref=["']([^"']*${param}=[^"']*)["'][^>]*>`, 'gi');
  for (const match of html.matchAll(startLinks)) {
    candidates.push(match[1]);
  }
  return filterNextUrls(candidates, pageUrl, config, pageInfo);
}

function extractPageInfoText($, config, vehicles) {
  const cfg = config.extraction.pageInfoText;
  if (cfg) {
    for (const selector of cfg.selectors || []) {
      const text = $(selector).first().text();
      if (!text) continue;
      const hit = applyRegex(normalizeWhitespace(text), cfg.regex);
      if (hit) {
        const totalCount = parseInteger(hit);
        if (totalCount != null) {
          return { totalCount, pageSize: vehicles.length || null, pageStart: null };
        }
      }
    }
  }
  return { totalCount: null, pageSize: vehicles.length || null, pageStart: null };
}

function coverage(vehicles) {
  const out = {};
  for (const field of CANONICAL_FIELDS) {
    out[field] = vehicles.filter((vehicle) => vehicle[field] !== null && vehicle[field] !== undefined).length;
  }
  return out;
}

export function extractPage(html, pageUrl, config) {
  const $ = cheerio.load(html);
  const layerStats = {};
  const layerResults = [];

  const extractors = {
    embedded: extractEmbedded,
    jsonld: extractJsonLd,
    dataAttributes: extractDataAttributes,
    dom: extractDom,
  };

  for (const name of config.extraction.order) {
    let result;
    try {
      result = extractors[name]($, html, pageUrl, config);
    } catch (error) {
      result = { vehicles: [], pageInfo: null, used: [], errors: [error.message] };
    }
    const warnings = { invalidVin: 0, missingVin: 0 };
    const finalized = result.vehicles
      .map((vehicle) => finalizeVehicle(vehicle, pageUrl, config, warnings))
      .filter(Boolean);

    layerStats[name] = {
      count: finalized.length,
      invalidVin: warnings.invalidVin,
      missingVin: warnings.missingVin,
      errors: result.errors || [],
      fields: coverage(finalized),
      used: result.used || [],
    };
    layerResults.push({ name, ...result, vehicles: finalized });
  }

  const merged = new Map();
  let primaryLayer = null;

  for (const layer of layerResults) {
    if (layer.vehicles.length && !primaryLayer) primaryLayer = layer.name;
    for (const vehicle of layer.vehicles) {
      const existing = merged.get(vehicle.vin);
      if (!existing) {
        merged.set(vehicle.vin, {
          ...vehicle,
          extraction: { primary: layer.name, used: [layer.name] },
        });
        continue;
      }
      if (!existing.extraction.used.includes(layer.name)) existing.extraction.used.push(layer.name);
      for (const [field, value] of Object.entries(vehicle)) {
        if (existing[field] === null || existing[field] === undefined || existing[field] === '') {
          if (value !== null && value !== undefined && value !== '') existing[field] = value;
        }
      }
    }
  }

  const vehicles = [...merged.values()];
  for (const vehicle of vehicles) {
    if (!vehicle.stock) vehicle.status = 'In Transit';
  }
  const embeddedLayer = layerResults.find((layer) => layer.name === 'embedded');
  let pageInfo = embeddedLayer?.pageInfo || null;
  if (!pageInfo?.totalCount) pageInfo = extractPageInfoText($, config, vehicles);
  if (!pageInfo.pageSize) pageInfo.pageSize = vehicles.length || config.crawl.pagination.pageSizeFallback || null;

  const errors = layerResults.flatMap((layer) =>
    (layer.errors || []).map((message) => `${layer.name}: ${message}`),
  );

  return {
    vehicles,
    pageInfo,
    nextUrls: extractNextUrls($, pageUrl, config, pageInfo),
    primaryLayer,
    invalidVin: primaryLayer ? layerStats[primaryLayer]?.invalidVin || 0 : 0,
    layers: layerStats,
    errors,
  };
}

// Lightweight zero-DOM extractor for Workers/Pages Functions on the 10ms Free CPU budget.
// Scans only inline <script> blocks for embedded inventory JSON; returns null if not found
// so callers can fall back to full cheerio parsing when needed.
export function extractPageEmbeddedFast(html, pageUrl, config) {
  const cfg = config.extraction?.embedded;
  if (!cfg?.markers?.length) return null;

  for (const marker of cfg.markers) {
    let pos = 0;
    while (pos < html.length) {
      const hit = html.indexOf(marker.scriptContains, pos);
      if (hit < 0) break;
      const openEnd = html.lastIndexOf('<script', hit);
      const closeStart = html.indexOf('</script', hit);
      if (openEnd >= 0 && closeStart > hit) {
        const tagClose = html.indexOf('>', openEnd);
        if (tagClose >= 0 && tagClose < hit) {
          const openTag = html.slice(openEnd, tagClose + 1);
          if (!/\bsrc\s*=/i.test(openTag)) {
            const script = html.slice(tagClose + 1, closeStart);
            const data = parseAssignedJson(script, marker);
            const list = data ? getPath(data, marker.arrayPath) : null;
            if (Array.isArray(list) && list.length > 0) {
              const warnings = { invalidVin: 0, missingVin: 0 };
              const merged = new Map();
              for (const item of list) {
                const finalized = finalizeVehicle(
                  mapEmbeddedVehicle(item, marker, pageUrl, config),
                  pageUrl,
                  config,
                  warnings,
                );
                if (!finalized || merged.has(finalized.vin)) continue;
                merged.set(finalized.vin, {
                  ...finalized,
                  extraction: { primary: 'embedded', used: ['embedded'] },
                });
              }
              const vehicles = [...merged.values()];
              const loanerVinsFromDom = new Set();
              const vinCards = [
                ...html.matchAll(/<(?:li|div|article)\b[^>]*\bdata-vin="([A-HJ-NPR-Z0-9]{17})"/gi),
              ];
              for (let i = 0; i < vinCards.length; i += 1) {
                const start = vinCards[i].index;
                const end =
                  i + 1 < vinCards.length
                    ? Math.min(vinCards[i + 1].index, start + 12000)
                    : Math.min(html.length, start + 12000);
                const slice = html.slice(start, end);
                if (hasLoanerBadgeText(slice) || hasLoanerAttribute(slice)) {
                  loanerVinsFromDom.add(vinCards[i][1].toUpperCase());
                }
              }
              for (const vehicle of vehicles) {
                if (!vehicle.stock) vehicle.status = 'In Transit';
                if (isLoanerPageUrl(pageUrl) || loanerVinsFromDom.has(vehicle.vin)) {
                  vehicle.condition = 'Loaner';
                }
              }
              const pageInfo = {
                // Dealer.com advertises the store total, so this may authorize removals.
                totalCountTrusted: true,
                totalCount: parseInteger(getPath(data, marker.totalCountPath)),
                pageStart: parseInteger(getPath(data, marker.pageStartPath)),
                pageSize:
                  parseInteger(getPath(data, marker.pageSizePath)) ||
                  vehicles.length ||
                  config.crawl.pagination.pageSizeFallback ||
                  null,
              };
              return {
                vehicles,
                pageInfo,
                nextUrls: extractNextUrlsFast(html, pageUrl, config, pageInfo),
                primaryLayer: 'embedded',
                invalidVin: warnings.invalidVin,
                layers: {
                  embedded: {
                    count: vehicles.length,
                    invalidVin: warnings.invalidVin,
                    missingVin: warnings.missingVin,
                    errors: [],
                    fields: coverage(vehicles),
                    used: [{ marker: marker.name, items: list.length }],
                  },
                },
                errors: [],
              };
            }
          }
        }
      }
      pos = hit + marker.scriptContains.length;
    }
  }
  return null;
}

function decodeEntities(value) {
  return String(value ?? '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&#x27;/gi, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

// Zero-DOM card scan for Team Velocity listing pages (Baton Rouge). Each vehicle is a
// `div[data-itemid]` carrying a 17-character VIN, a VDP link, a title and a price block; the
// page states its own size in `Results: N Vehicles`. Scanning beats parsing 500 KB with cheerio
// inside a Worker's CPU budget.
export function extractPageSrpFast(html, pageUrl, config) {
  const text = String(html || '');
  const cards = [...text.matchAll(/<div\b[^>]*\bdata-itemid="[^"]*"/g)];
  if (!cards.length) return null;

  const warnings = { invalidVin: 0, missingVin: 0 };
  const merged = new Map();

  // The advertised price lives in a CTA element that is not always inside the card markup (the
  // site renders it in a sibling), so index the whole page by VIN before slicing cards.
  const ctaPrices = new Map();
  for (const tag of text.matchAll(/<[^>]*\bdata-cta-params="([^"]*)"[^>]*>/gi)) {
    const vin = /-([A-HJ-NPR-Z0-9]{17})\b/.exec(tag[0])?.[1];
    const value = /priceValue(?:&quot;|")\s*:\s*([\d.]+)/.exec(tag[1])?.[1];
    if (vin && value) ctaPrices.set(vin, value);
  }

  for (let index = 0; index < cards.length; index += 1) {
    const start = cards[index].index;
    const end =
      index + 1 < cards.length ? cards[index + 1].index : Math.min(text.length, start + 12000);
    const card = text.slice(start, end);

    const vin =
      /\bdata-vin="([A-HJ-NPR-Z0-9]{17})"/.exec(card)?.[1] ||
      /\bdata-itemid="[^"]*?([A-HJ-NPR-Z0-9]{17})"/.exec(card)?.[1];
    if (!vin) {
      warnings.missingVin += 1;
      continue;
    }

    const title = /\bvehiclebox-title-main"[^>]*>([^<]+)</.exec(card)?.[1];
    const href = /<a\b[^>]*\bhref="([^"]*\/viewdetails\/[^"]*)"/.exec(card)?.[1];
    // The card's summary panel is the list price only while it sits above the advertised price;
    // when the site puts the sale price there, the panel is the price and there is no MSRP to
    // report. A printed MSRP label always outranks the panel.
    const panelPrice = /-price-summary-value"[^>]*>\s*\$?\s*([\d,]+)/.exec(card)?.[1] || null;
    const labeledMsrp =
      /\b(?:Total\s+MSRP|Base\s+MSRP|MSRP|Sticker\s+Price|List\s+Price)\b[\s\S]{0,80}?\$?\s*([\d,]{4,})/i.exec(
        card,
      )?.[1] ||
      /\bdata-msrp="([\d,.]+)"/i.exec(card)?.[1] ||
      /msrp&quot;:([\d.]+)/i.exec(card)?.[1] ||
      null;
    const ctaPrice =
      ctaPrices.get(vin) || /priceValue(?:&quot;|")\s*:\s*([\d.]+)/.exec(card)?.[1] || null;
    const savingsText =
      /(?:Dealer\s+Discount|Savings|You\s+Save|Discount)\b[\s\S]{0,60}?\$\s*([\d,]{2,})/i.exec(card)?.[1] ||
      null;
    const image = /<img\b[^>]*\bsrc="(https:\/\/content\.[^"]+)"/.exec(card)?.[1];
    const isLoanerCard = isLoanerPageUrl(pageUrl) || hasLoanerBadgeText(card) || hasLoanerAttribute(card);
    const condition = isLoanerCard
      ? 'Loaner'
      : /\/viewdetails\/(new|used|certified)\//i.exec(href || '')?.[1] || null;
    const stock =
      /\bdata-stock="([A-Z0-9-]+)"/i.exec(card)?.[1] ||
      /stockNumber&quot;:&quot;([A-Z0-9-]+)&quot;/i.exec(card)?.[1] ||
      /\bStock\s*#?\s*:?\s*(?:<[^>]+>\s*)*([A-Z0-9-]{3,16})/i.exec(card)?.[1] ||
      null;

    const parsedPrice = parseMoney(ctaPrice ?? panelPrice ?? null);
    const parsedSavings = parseMoney(savingsText);
    const parsedPanel = parseMoney(panelPrice);
    let parsedMsrp = parseMoney(labeledMsrp);
    if (parsedMsrp == null && parsedPanel != null && parsedPrice != null && parsedPanel > parsedPrice) {
      parsedMsrp = parsedPanel;
    }
    if (
      parsedMsrp == null &&
      parsedPrice != null &&
      parsedSavings != null &&
      parsedSavings > 0
    ) {
      parsedMsrp = parsedPrice + parsedSavings;
    }

    const finalized = finalizeVehicle(
      {
        vin,
        stock,
        title: title ? normalizeWhitespace(decodeEntities(title)) : null,
        price: parsedPrice,
        msrp: parsedMsrp,
        savings: parsedSavings,
        condition: condition ? condition[0].toUpperCase() + condition.slice(1).toLowerCase() : null,
        detailUrl: href ?? null,
        imageUrl: image ?? null,
        extractionLayer: 'srpCards',
        extractionMeta: {},
      },
      pageUrl,
      config,
      warnings,
    );
    if (finalized && !merged.has(finalized.vin)) {
      merged.set(finalized.vin, { ...finalized, extraction: { primary: 'srpCards', used: ['srpCards'] } });
    }
  }

  const vehicles = [...merged.values()];
  for (const vehicle of vehicles) {
    if (!vehicle.stock) vehicle.status = 'In Transit';
  }
  if (!vehicles.length) return null;

  // "Results: 13 Vehicles" is the size of this filtered listing, so it can authorize removals
  // once a capture holds every model page.
  const resultsLabel = /vehicle_results_label"[^>]*>\s*Results:\s*([\d,]+)\s+Vehicles?/i.exec(text);
  const totalCount = resultsLabel ? parseInteger(resultsLabel[1]) : null;

  return {
    vehicles,
    pageInfo: {
      totalCount,
      totalCountTrusted: totalCount != null,
      totalCountSource: 'results-label',
      pageStart: null,
      pageSize: vehicles.length,
    },
    nextUrls: [],
    primaryLayer: 'srpCards',
    invalidVin: warnings.invalidVin,
    layers: {
      srpCards: {
        count: vehicles.length,
        invalidVin: warnings.invalidVin,
        missingVin: warnings.missingVin,
        errors: [],
        fields: coverage(vehicles),
        used: [{ cards: cards.length }],
      },
    },
    errors: [],
  };
}

// Zero-DOM JSON-LD scan for browser captures of sites that publish schema.org Vehicle data
// instead of a Dealer.com payload. Reuses the same field mapping and VIN validation as the
// cheerio layer, so a captured page lands in the same record shape as a swept one.
export function extractPageJsonLdFast(html, pageUrl, config) {
  const cfg = config.extraction?.jsonld;
  if (!cfg) return null;

  const blocks = [];
  const scriptPattern = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  for (const match of String(html).matchAll(scriptPattern)) {
    const text = match[1].trim();
    if (!text) continue;
    try {
      blocks.push(JSON.parse(text.replace(/^<!--/, '').replace(/-->$/, '')));
    } catch {
      // A malformed block is skipped; another block usually carries the listing.
    }
  }
  if (!blocks.length) return null;

  const warnings = { invalidVin: 0, missingVin: 0 };
  const merged = new Map();
  let renderedCount = null;
  let declaredTotal = null;

  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 8) return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child, depth + 1);
      return;
    }
    const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
    if (types.includes('ItemList') && renderedCount == null) {
      const count = parseInteger(node.numberOfItems);
      if (count != null) renderedCount = count;
    }
    // Some Team Velocity pages state the whole inventory in prose while rendering only a few
    // cards, e.g. "Browse 80 total new Volvo vehicles for sale". That number is the store's,
    // unlike the ItemList, which only counts this render.
    if (declaredTotal == null && typeof node.description === 'string') {
      const match = node.description.match(/([\d,]+)\s+total\s+(?:[a-z-]+\s+){0,3}vehicles/i);
      const count = match ? parseInteger(match[1]) : null;
      if (count != null) declaredTotal = count;
    }
    if (looksLikeVehicleNode(node)) {
      const finalized = finalizeVehicle(
        mapJsonLdVehicle(unwrapJsonLdItem(node), pageUrl, config),
        pageUrl,
        config,
        warnings,
      );
      if (finalized && !merged.has(finalized.vin)) {
        merged.set(finalized.vin, { ...finalized, extraction: { primary: 'jsonld', used: ['jsonld'] } });
      }
      return;
    }
    for (const value of Object.values(node)) walk(value, depth + 1);
  };
  for (const block of blocks) walk(block, 0);

  const vehicles = [...merged.values()];
  for (const vehicle of vehicles) {
    if (!vehicle.stock) vehicle.status = 'In Transit';
  }
  // An overview page may state the store total without listing a single car, so it still counts.
  if (!vehicles.length && declaredTotal == null) return null;

  return {
    vehicles,
    // A stated total covers the whole store; an ItemList only covers what this render served.
    pageInfo: {
      totalCount: declaredTotal ?? renderedCount,
      totalCountTrusted: declaredTotal != null,
      totalCountSource: declaredTotal != null ? 'collection-page' : 'item-list',
      renderTotal: renderedCount,
      pageStart: null,
      pageSize: vehicles.length || null,
    },
    nextUrls: [],
    primaryLayer: 'jsonld',
    invalidVin: warnings.invalidVin,
    layers: {
      jsonld: {
        count: vehicles.length,
        invalidVin: warnings.invalidVin,
        missingVin: warnings.missingVin,
        errors: [],
        fields: coverage(vehicles),
        used: [{ blocks: blocks.length }],
      },
    },
    errors: [],
  };
}

export function diagnosePage(html, pageUrl, config) {
  const result = extractPage(html, pageUrl, config);
  return {
    url: pageUrl,
    vehicles: result.vehicles.length,
    primaryLayer: result.primaryLayer,
    pageInfo: result.pageInfo,
    nextUrls: result.nextUrls,
    layers: result.layers,
    errors: result.errors,
    samples: result.vehicles.slice(0, 5),
  };
}
