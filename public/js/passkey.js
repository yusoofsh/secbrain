function passkeySupported() {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    typeof window.PublicKeyCredential === 'function' &&
    !!(navigator.credentials && navigator.credentials.create && navigator.credentials.get)
  )
}

function passkeyB64urlToBuffer(value) {
  const pad = value.length % 4 === 0 ? '' : '='.repeat(4 - (value.length % 4))
  const b64 = value.replace(/-/g, '+').replace(/_/g, '/') + pad
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes.buffer
}

function passkeyBufferToB64url(buffer) {
  const bytes = new Uint8Array(buffer)
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function passkeyCredentialJson(credential) {
  const response = credential.response
  const out = {
    id: credential.id,
    rawId: passkeyBufferToB64url(credential.rawId),
    type: credential.type,
    response: {
      clientDataJSON: passkeyBufferToB64url(response.clientDataJSON),
    },
  }
  if (response.attestationObject) out.response.attestationObject = passkeyBufferToB64url(response.attestationObject)
  if (response.authenticatorData) out.response.authenticatorData = passkeyBufferToB64url(response.authenticatorData)
  if (response.signature) out.response.signature = passkeyBufferToB64url(response.signature)
  if (response.userHandle) out.response.userHandle = passkeyBufferToB64url(response.userHandle)
  if (typeof response.getTransports === 'function') out.response.transports = response.getTransports()
  return out
}

function initPasskeyUi() {
  if (passkeySupported()) return
  const btn = document.getElementById('auth-passkey')
  if (btn) btn.style.display = 'none'
}

async function passkeySignIn() {
  const err = document.getElementById('auth-error')
  const btn = document.getElementById('auth-passkey')
  const urlInput = document.getElementById('auth-url')
  const url = (
    (urlInput && urlInput.value.trim()) ||
    (typeof window !== 'undefined' && window.location && window.location.origin) ||
    ''
  ).replace(/\/$/, '')
  if (!passkeySupported()) {
    if (err) err.textContent = t('auth.passkeyNotSupported')
    return
  }
  if (!url) {
    if (err) err.textContent = t('auth.fillBoth')
    return
  }
  if (btn) {
    btn.disabled = true
    btn.textContent = t('auth.passkeySigningIn')
  }
  if (err) err.textContent = ''
  try {
    const optRes = await fetch(`${url}/auth/passkey/login/options`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    const options = await optRes.json().catch(() => ({}))
    if (!optRes.ok || !options.challenge) throw new Error(options.error || t('auth.passkeyFailed'))
    const publicKey = {
      challenge: passkeyB64urlToBuffer(options.challenge),
      rpId: options.rpId,
      timeout: options.timeout || 60000,
      userVerification: options.userVerification || 'preferred',
      allowCredentials: (options.allowCredentials || []).map((c) => ({
        ...c,
        id: passkeyB64urlToBuffer(c.id),
      })),
    }
    const credential = await navigator.credentials.get({ publicKey })
    const verRes = await fetch(`${url}/auth/passkey/login/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: passkeyCredentialJson(credential) }),
    })
    const data = await verRes.json().catch(() => ({}))
    if (!verRes.ok || !data.ok || !data.token) {
      const message =
        data.code === 'suspended'
          ? t('auth.accountSuspended')
          : data.code === 'removed'
            ? t('auth.accountRemoved')
            : data.code === 'invalid_token'
              ? t('auth.invalidToken')
              : data.error || t('auth.passkeyFailed')
      throw new Error(message)
    }
    localStorage.setItem('sb_url', url)
    localStorage.setItem('sb_token', data.token)
    WORKER_URL = url
    AUTH_TOKEN = data.token
    showApp()
  } catch (e) {
    if (err) {
      const cancelled = e && (e.name === 'NotAllowedError' || e.name === 'AbortError')
      err.textContent = cancelled ? t('auth.passkeyCancelled') : e && e.message ? e.message : t('auth.passkeyFailed')
    }
    if (btn) {
      btn.disabled = false
      btn.textContent = t('auth.passkeySignIn')
    }
  }
}

function openPasskeysSheet() {
  closeMenu()
  const sheet = document.getElementById('passkeys-sheet')
  if (sheet) sheet.classList.add('open')
  const status = document.getElementById('passkey-status')
  if (status) status.textContent = ''
  loadPasskeys()
}

function closePasskeysSheet() {
  const sheet = document.getElementById('passkeys-sheet')
  if (sheet) sheet.classList.remove('open')
}

function passkeyAuthHeaders(extra) {
  return { Authorization: `Bearer ${AUTH_TOKEN}`, ...(extra || {}) }
}

async function loadPasskeys() {
  const list = document.getElementById('passkeys-list')
  if (!list) return
  try {
    const res = await fetch(`${WORKER_URL}/auth/passkeys`, { headers: passkeyAuthHeaders() })
    const data = await res.json().catch(() => ({}))
    if (!res.ok || !data.ok) throw new Error(data.error || t('passkey.loadFailed'))
    const items = data.passkeys || []
    if (!items.length) {
      list.innerHTML = `<p class="digest-note">${escHtml(t('passkey.empty'))}</p>`
      return
    }
    list.innerHTML = items
      .map((p) => {
        const name = p.name || t('passkey.unnamed')
        const created =
          typeof formatDateUI === 'function'
            ? formatDateUI(p.created_at, { year: 'numeric', month: 'short', day: 'numeric' })
            : ''
        const lastUsed =
          p.last_used_at && typeof formatDateUI === 'function'
            ? formatDateUI(p.last_used_at, { year: 'numeric', month: 'short', day: 'numeric' })
            : ''
        const meta =
          escHtml(t('passkey.created', { date: created })) +
          (lastUsed ? ' · ' + escHtml(t('passkey.lastUsed', { date: lastUsed })) : '')
        return `<div class="digest-candidate-row">
          <div class="digest-candidate-label">
            <span>${escHtml(name)}</span>
            <span class="digest-candidate-count">${meta}</span>
          </div>
          <button class="digest-btn digest-btn--quiet" type="button" onclick="deletePasskey('${escAttr(p.id)}')">${escHtml(t('passkey.delete'))}</button>
        </div>`
      })
      .join('')
  } catch (e) {
    list.innerHTML = `<p class="digest-note">${escHtml(e.message || t('passkey.loadFailed'))}</p>`
  }
}

async function addPasskey() {
  const btn = document.getElementById('passkey-add-btn')
  const status = document.getElementById('passkey-status')
  const nameInput = document.getElementById('passkey-name')
  if (!passkeySupported()) {
    if (status) status.textContent = t('passkey.notSupported')
    return
  }
  if (!WORKER_URL || !AUTH_TOKEN) return
  if (btn) {
    btn.disabled = true
    btn.textContent = t('passkey.adding')
  }
  if (status) status.textContent = ''
  try {
    const optRes = await fetch(`${WORKER_URL}/auth/passkey/register/options`, {
      method: 'POST',
      headers: passkeyAuthHeaders({ 'Content-Type': 'application/json' }),
      body: '{}',
    })
    const options = await optRes.json().catch(() => ({}))
    if (!optRes.ok || !options.challenge) throw new Error(options.error || t('passkey.addFailed'))
    const publicKey = {
      challenge: passkeyB64urlToBuffer(options.challenge),
      rp: { name: (options.rp && options.rp.name) || 'Second Brain', id: options.rp && options.rp.id },
      user: {
        id: passkeyB64urlToBuffer(options.user.id),
        name: options.user.name,
        displayName: options.user.displayName,
      },
      pubKeyCredParams: options.pubKeyCredParams || [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      timeout: options.timeout || 60000,
      attestation: options.attestation || 'none',
      authenticatorSelection: options.authenticatorSelection || {
        residentKey: 'preferred',
        userVerification: 'preferred',
      },
      excludeCredentials: (options.excludeCredentials || []).map((c) => ({
        ...c,
        id: passkeyB64urlToBuffer(c.id),
      })),
    }
    const credential = await navigator.credentials.create({ publicKey })
    const name = nameInput && nameInput.value.trim() ? nameInput.value.trim() : ''
    const verRes = await fetch(`${WORKER_URL}/auth/passkey/register/verify`, {
      method: 'POST',
      headers: passkeyAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ credential: passkeyCredentialJson(credential), name }),
    })
    const data = await verRes.json().catch(() => ({}))
    if (!verRes.ok || !data.ok) throw new Error(data.error || t('passkey.addFailed'))
    if (nameInput) nameInput.value = ''
    if (status) status.textContent = t('passkey.added')
    await loadPasskeys()
  } catch (e) {
    const cancelled = e && (e.name === 'NotAllowedError' || e.name === 'AbortError')
    if (status) status.textContent = cancelled ? t('passkey.cancelled') : e && e.message ? e.message : t('passkey.addFailed')
  } finally {
    if (btn) {
      btn.disabled = false
      btn.textContent = t('passkey.add')
    }
  }
}

async function deletePasskey(id) {
  const status = document.getElementById('passkey-status')
  try {
    const res = await fetch(`${WORKER_URL}/auth/passkeys/delete`, {
      method: 'POST',
      headers: passkeyAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ id }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok || !data.ok) throw new Error(data.error || t('passkey.deleteFailed'))
    if (status) status.textContent = t('passkey.deleted')
    await loadPasskeys()
  } catch (e) {
    if (status) status.textContent = e.message || t('passkey.deleteFailed')
  }
}

async function passkeyLogout() {
  if (!WORKER_URL || !AUTH_TOKEN) return
  try {
    await fetch(`${WORKER_URL}/auth/passkey/logout`, {
      method: 'POST',
      headers: passkeyAuthHeaders(),
    })
  } catch {}
}
