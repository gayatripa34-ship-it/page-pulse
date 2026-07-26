'use strict';

const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const NodeCache = require('node-cache');

const router = express.Router();

const CACHE_TTL_SECONDS = 300;
const cache = new NodeCache({ stdTTL: CACHE_TTL_SECONDS, checkperiod: 60 });

const FETCH_TIMEOUT_MS = 5000;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const BLOCKED_HOSTNAMES = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);

// RFC 1918 / loopback / link-local ranges. Blocks common SSRF targets
// (internal services, cloud metadata endpoints) in addition to the
// explicitly-required localhost/private ranges.
const PRIVATE_IPV4_PATTERNS = [
  /^10\./,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /^192\.168\./,
  /^127\./,
  /^169\.254\./,
];

/**
 * Validates that a URL is well-formed, http(s), and does not point at
 * localhost or a private/internal IP range.
 * @returns {{ ok: true, url: URL } | { ok: false, error: string }}
 */
function validateUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { ok: false, error: '"url" is required and must be a string.' };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'Invalid URL syntax.' };
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { ok: false, error: 'Only http and https URLs are supported.' };
  }

  const hostname = parsed.hostname.toLowerCase();

  if (BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith('.localhost')) {
    return { ok: false, error: 'Requests to localhost are not allowed.' };
  }

  if (PRIVATE_IPV4_PATTERNS.some((pattern) => pattern.test(hostname))) {
    return { ok: false, error: 'Requests to private/internal IP ranges are not allowed.' };
  }

  return { ok: true, url: parsed };
}

function countMissingAltImages($) {
  let missing = 0;
  $('img').each((_, el) => {
    const alt = $(el).attr('alt');
    if (alt === undefined || alt.trim() === '') {
      missing += 1;
    }
  });
  return missing;
}

function countWords($) {
  const text = $('body').text() || '';
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length;
}

function extractSecurityHeaders(headers) {
  return {
    hsts: headers['strict-transport-security'] || null,
    xFrameOptions: headers['x-frame-options'] || null,
    contentSecurityPolicy: headers['content-security-policy'] || null,
  };
}

async function runAudit(targetUrl) {
  const startedAt = Date.now();
  let response;

  try {
    response = await axios.get(targetUrl, {
      timeout: FETCH_TIMEOUT_MS,
      headers: { 'User-Agent': USER_AGENT },
      // Accept any status so we can report it as part of the audit
      // instead of treating 4xx/5xx target responses as request failures.
      validateStatus: () => true,
      maxRedirects: 5,
      responseType: 'text',
    });
  } catch (err) {
    if (err.code === 'ECONNABORTED' || err.message?.toLowerCase().includes('timeout')) {
      const timeoutError = new Error(`Request to target URL timed out after ${FETCH_TIMEOUT_MS}ms.`);
      timeoutError.status = 504;
      throw timeoutError;
    }
    if (err.code === 'ENOTFOUND') {
      const dnsError = new Error('Could not resolve the target host.');
      dnsError.status = 400;
      throw dnsError;
    }
    if (err.code === 'ECONNREFUSED') {
      const refusedError = new Error('Connection refused by the target server.');
      refusedError.status = 400;
      throw refusedError;
    }
    const fetchError = new Error(`Failed to fetch target URL: ${err.message}`);
    fetchError.status = 500;
    throw fetchError;
  }

  const responseTimeMs = Date.now() - startedAt;

  let audit;
  try {
    const $ = cheerio.load(response.data || '');

    audit = {
      statusCode: response.status,
      responseTimeMs,
      title: $('title').first().text().trim() || null,
      metaDescription: $('meta[name="description"]').attr('content')?.trim() || null,
      h1Count: $('h1').length,
      imagesMissingAlt: countMissingAltImages($),
      wordCount: countWords($),
      securityHeaders: extractSecurityHeaders(response.headers),
    };
  } catch (err) {
    const parseError = new Error(`Failed to parse page content: ${err.message}`);
    parseError.status = 500;
    throw parseError;
  }

  return audit;
}

router.post('/', async (req, res) => {
  const { url } = req.body || {};

  const validation = validateUrl(url);
  if (!validation.ok) {
    return res.status(400).json({ error: validation.error });
  }

  const normalizedUrl = validation.url.toString();
  const cached = cache.get(normalizedUrl);
  if (cached) {
    return res.status(200).json({ ...cached, url: normalizedUrl, cached: true });
  }

  try {
    const audit = await runAudit(normalizedUrl);
    cache.set(normalizedUrl, audit);
    return res.status(200).json({ ...audit, url: normalizedUrl, cached: false });
  } catch (err) {
    req.log?.warn({ err, url: normalizedUrl }, 'audit failed');
    return res.status(err.status || 500).json({ error: err.message || 'Unexpected error running audit.' });
  }
});

module.exports = router;
module.exports.validateUrl = validateUrl;
module.exports._cache = cache;
