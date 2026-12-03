// Stable unpacked extension identity from extension/manifest.json.
export const extensionOrigin = 'chrome-extension://gjafdijmjmcipepggdhlaolceaipdhcl';

export function allowedPageRequest(req) {
  const origin = req.headers.origin;
  const extensions = [extensionOrigin, ...(process.env.VOICESITE_EXTENSION_IDS || '').split(',').map(id => id.trim()).filter(id => /^[a-p]{32}$/.test(id)).map(id => 'chrome-extension://' + id)];
  if (extensions.includes(origin)) return true;
  return req.headers['sec-fetch-site'] !== 'cross-site' && (!origin || [`http://${req.headers.host}`, `https://${req.headers.host}`].includes(origin));
}
