const bridgeUrlInput = document.getElementById('bridgeUrl');
const bridgeTokenInput = document.getElementById('bridgeToken');
const domainFilterInput = document.getElementById('domainFilter');
const statusEl = document.getElementById('status');

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.className = isError ? 'error' : '';
}

chrome.storage.local.get(['bridgeUrl', 'bridgeToken', 'domainFilter'], (saved) => {
  if (saved.bridgeUrl) bridgeUrlInput.value = saved.bridgeUrl;
  if (saved.bridgeToken) bridgeTokenInput.value = saved.bridgeToken;
  if (saved.domainFilter) domainFilterInput.value = saved.domainFilter;
});

async function collectCookies() {
  const filter = domainFilterInput.value.trim();
  if (filter === '*') {
    return chrome.cookies.getAll({});
  }
  if (filter) {
    return chrome.cookies.getAll({ domain: filter });
  }
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!activeTab || !activeTab.url || !/^https?:\/\//i.test(activeTab.url)) {
    throw new Error('当前标签页不是 HTTP/HTTPS 页面，请填写域名或 * 同步全部。');
  }
  return chrome.cookies.getAll({ url: activeTab.url });
}

function saveSettings() {
  chrome.storage.local.set({
    bridgeUrl: bridgeUrlInput.value.trim(),
    bridgeToken: bridgeTokenInput.value.trim(),
    domainFilter: domainFilterInput.value.trim(),
  });
}

document.getElementById('syncBtn').addEventListener('click', async () => {
  saveSettings();
  const baseUrl = bridgeUrlInput.value.trim().replace(/\/+$/, '');
  const token = bridgeTokenInput.value.trim();
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/i.test(baseUrl)) {
    setStatus('请输入有效的本机 Echora 桥接地址（如 http://127.0.0.1:12345）。', true);
    return;
  }
  if (!token) {
    setStatus('请填写从 Echora 复制的配对令牌。', true);
    return;
  }
  setStatus('正在读取并同步 Cookies…');
  try {
    const cookies = await collectCookies();
    const response = await fetch(`${baseUrl}/import`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ cookies }),
    });
    const payload = await response.json();
    if (!response.ok) {
      throw new Error(payload.error || `HTTP ${response.status}`);
    }
    setStatus(`同步完成：导入 ${payload.imported} 条，跳过 ${payload.skipped} 条，失败 ${payload.failed} 条。`);
  } catch (error) {
    setStatus(`同步失败：${error.message || String(error)}`, true);
  }
});

document.getElementById('exportBtn').addEventListener('click', async () => {
  saveSettings();
  setStatus('正在导出 JSON…');
  try {
    const cookies = await collectCookies();
    const blob = new Blob([JSON.stringify(cookies, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'chrome-cookies.json';
    link.click();
    URL.revokeObjectURL(url);
    setStatus(`已导出 ${cookies.length} 条 Cookies。`);
  } catch (error) {
    setStatus(`导出失败：${error.message || String(error)}`, true);
  }
});
