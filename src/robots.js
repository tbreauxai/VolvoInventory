function ruleToRegex(pattern) {
  let body = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === '*') body += '.*';
    else if (char === '$' && i === pattern.length - 1) body += '$';
    else body += char.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${body}`);
}

function matchesRule(pattern, pathname) {
  if (!pattern || pattern === '/') return pattern === '/';
  if (!pattern.includes('*') && !pattern.endsWith('$')) {
    return pathname.startsWith(pattern);
  }
  return ruleToRegex(pattern).test(pathname);
}

export function parseRobots(text) {
  const groups = [];
  let current = null;
  let expectingAgents = false;

  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (field === 'user-agent') {
      if (!current || !expectingAgents) {
        current = { agents: [], rules: [], crawlDelay: null };
        groups.push(current);
        expectingAgents = true;
      }
      current.agents.push(value.toLowerCase());
      continue;
    }

    if (!current) continue;
    expectingAgents = false;

    if (field === 'allow' || field === 'disallow') {
      if (value) current.rules.push({ type: field, path: value });
    } else if (field === 'crawl-delay') {
      const delay = Number(value);
      if (Number.isFinite(delay)) current.crawlDelay = delay;
    }
  }

  return { groups };
}

export function selectRobotsGroup(parsed, userAgentToken) {
  const token = String(userAgentToken || '').toLowerCase();
  const groups = parsed?.groups || [];
  const specific = groups.filter((group) => group.agents.some((agent) => agent !== '*' && token.includes(agent)));
  if (specific.length) {
    return {
      agents: specific.flatMap((group) => group.agents),
      rules: specific.flatMap((group) => group.rules),
      crawlDelay: specific.find((group) => group.crawlDelay != null)?.crawlDelay ?? null,
    };
  }
  const wildcard = groups.filter((group) => group.agents.includes('*'));
  if (wildcard.length) {
    return {
      agents: ['*'],
      rules: wildcard.flatMap((group) => group.rules),
      crawlDelay: wildcard.find((group) => group.crawlDelay != null)?.crawlDelay ?? null,
    };
  }
  return { agents: [], rules: [], crawlDelay: null };
}

export function isAllowedByRobots(parsed, userAgentToken, pathname) {
  const group = selectRobotsGroup(parsed, userAgentToken);
  let best = null;
  for (const rule of group.rules) {
    if (!matchesRule(rule.path, pathname)) continue;
    const length = rule.path.length;
    if (!best || length > best.length || (length === best.length && rule.type === 'allow')) {
      best = { type: rule.type, length };
    }
  }
  return {
    allowed: !best || best.type === 'allow',
    matchedRule: best,
    crawlDelaySeconds: group.crawlDelay,
    groupAgents: group.agents,
  };
}

export const __test = { matchesRule, ruleToRegex };
