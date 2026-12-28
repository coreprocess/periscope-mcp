// The browser's side of a host for the browser test: it shows the configuration page the way the extension asks a
// host to (docs/configuration-extension.md) and speaks MCP Apps to it by hand, as plain JSON-RPC over postMessage.
// What a host does on its server (fetching the page, calling the tools, keeping the configuration) is done by the
// test itself behind /open and /call.

const SUPPORTED_VERSIONS = ['2026-01-26', '2025-11-21'];

const statusElement = document.getElementById('host-status');
const setStatus = (text) => {
    statusElement.textContent = text;
};

const opened = await (await fetch('/open')).json();

const frame = document.createElement('iframe');
frame.id = 'view';
frame.title = 'Configuration';
// an opaque origin: scripts run, but the page is no one to the host or to anyone else
frame.setAttribute('sandbox', 'allow-scripts');
frame.src = '/loader.html';

let handedOver = false;
let initialized = false;

const post = (message) => {
    // an opaque origin has no name to address
    frame.contentWindow.postMessage(message, '*');
};
const answer = (id, result) => post({ jsonrpc: '2.0', id, result });
const refuse = (id, code, message) => post({ jsonrpc: '2.0', id, error: { code, message } });
const notify = (method, params) => post({ jsonrpc: '2.0', method, params });

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const callTool = async (id, params) => {
    if (!isObject(params) || typeof params.name !== 'string') return refuse(id, -32602, 'tools/call needs a name');
    // the host builds the request itself: of what the view sent, only the name and the arguments go on
    const response = await fetch('/call', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: params.name, arguments: params.arguments }),
    });
    const outcome = await response.json();
    if (outcome.error) return refuse(id, outcome.error.code, outcome.error.message);
    return answer(id, outcome.result);
};

const onRequest = ({ id, method, params }) => {
    if (method === 'ui/initialize') {
        const wanted = params?.protocolVersion;
        return answer(id, {
            protocolVersion: SUPPORTED_VERSIONS.includes(wanted) ? wanted : SUPPORTED_VERSIONS[0],
            hostInfo: { name: 'test-host', version: '0.0.0' },
            hostCapabilities: { serverTools: {} },
            hostContext: { theme: 'light', locale: 'en-GB', displayMode: 'inline', platform: 'web' },
        });
    }
    if (method === 'ping') return answer(id, {});
    if (!initialized) return refuse(id, -32600, 'not initialized');
    if (method === 'tools/call') return callTool(id, params);
    // ui/open-link, ui/message, ui/update-model-context and everything unknown
    return refuse(id, -32601, `${method} is not supported here`);
};

/** Follows the size the view reports, but never beyond what is visible: a dialog of the view is centred in the frame. */
const followSize = (size) => {
    if (typeof size?.height !== 'number' || !Number.isFinite(size.height)) return;
    const top = frame.getBoundingClientRect().top + window.scrollY;
    const visible = window.innerHeight - top - 16;
    frame.style.height = `${Math.max(Math.min(size.height, visible), 40)}px`;
};

const onNotification = ({ method, params }) => {
    if (method === 'ui/notifications/sandbox-proxy-ready') {
        // a frame that returns to the loader announces itself again: the page is handed over once
        if (handedOver) return setStatus('loader asked twice');
        handedOver = true;
        return notify('ui/notifications/sandbox-resource-ready', { html: opened.html });
    }
    if (method === 'ui/notifications/initialized') {
        initialized = true;
        notify('ui/notifications/tool-input', { arguments: opened.toolInput });
        notify('ui/notifications/tool-result', opened.toolResult);
        return setStatus('initialized');
    }
    if (method === 'ui/notifications/size-changed') return followSize(params);
};

window.addEventListener('message', (event) => {
    if (event.source !== frame.contentWindow) return;
    const message = event.data;
    if (!isObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return;
    if ('id' in message) return onRequest(message);
    return onNotification(message);
});

document.getElementById('frame').append(frame);
setStatus('waiting for the view');
