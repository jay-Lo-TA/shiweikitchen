let token = sessionStorage.getItem('shiwei-token') || '';
export function setToken(value) { token = value || ''; value ? sessionStorage.setItem('shiwei-token', value) : sessionStorage.removeItem('shiwei-token'); }
export async function api(path, options = {}) {
  const response = await fetch(`/api${path}`, { credentials: 'same-origin', ...options, headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...options.headers }, body: options.body ? JSON.stringify(options.body) : undefined });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) { if (response.status === 401 && !path.startsWith('/admin') && path !== '/me') { setToken(''); window.dispatchEvent(new Event('shiwei-session-expired')); } const error = new Error(data.error || '暂时无法连接，请稍后再试'); error.status = response.status; throw error; }
  return data;
}
export const money = value => Number(value || 0).toFixed(2);
export const statusNames = { unpaid: '待付款', pending: '待接单', preparing: '制作中', delivering: '配送中', completed: '已完成', cancelled: '已取消' };
