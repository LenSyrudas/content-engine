export async function apiJson(url, options = {}) {
  const { body, headers, ...rest } = options;
  let response;
  try {
    response = await fetch(url, {
      ...rest,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(headers || {}) },
      body: body !== undefined && typeof body !== 'string' ? JSON.stringify(body) : body,
    });
  } catch (error) {
    throw new Error(`Could not reach the local Content Engine service: ${error.message}`);
  }
  let data = null;
  const text = await response.text();
  if (text) {
    try { data = JSON.parse(text); } catch { data = { error: text.slice(0, 500) }; }
  }
  if (!response.ok) throw new Error(data?.error || `Request failed (HTTP ${response.status}).`);
  return data;
}

export const postJson = (url, body = {}) => apiJson(url, { method: 'POST', body });
export const deleteJson = (url) => apiJson(url, { method: 'DELETE' });
