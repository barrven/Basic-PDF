// 'system' follows the OS light/dark setting. The named themes after 'dark'
// are fixed palettes; each also tells the shell whether the native window
// chrome should be light or dark (see theme_for() in src-tauri/src/lib.rs).
const MODES = ['system', 'light', 'dark']
const PALETTES = ['nordic', 'synthwave', 'sage', 'classic']
export const PREFERENCES = [...MODES, ...PALETTES]

// Swatch colours shown in the picker: [background, surface, accent].
const SWATCHES = {
  nordic: ['#2E3440', '#3B4252', '#88C0D0'],
  synthwave: ['#170F26', '#231637', '#FF3EA5'],
  sage: ['#C9D3C4', '#F0F3EC', '#4F7F54'],
  classic: ['#D6CFC0', '#F8F4EA', '#2F5597'],
}

function swatchIcon(preference) {
  const [bg, surface, accent] = SWATCHES[preference]
  return `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="${surface}" stroke="${bg}" stroke-width="1.5"/><path d="M8 1.5a6.5 6.5 0 0 1 0 13z" fill="${accent}"/></svg>`
}

const PALETTE_ICON = `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.25a5.75 5.75 0 1 0 0 11.5c.9 0 1.3-.6 1.3-1.2 0-.7-.5-1-.5-1.6 0-.7.6-1.2 1.3-1.2h1.4a2.75 2.75 0 0 0 2.75-2.75C14.25 4.6 11.5 2.25 8 2.25z"/><circle cx="5.25" cy="7" r=".6" fill="currentColor"/><circle cx="7.5" cy="4.9" r=".6" fill="currentColor"/><circle cx="10.4" cy="5.4" r=".6" fill="currentColor"/></svg>`

const ICONS = {
  system: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="3" width="11" height="8" rx="1"/><path d="M6 13h4M8 11v2"/></svg>`,
  light: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="2.75"/><path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.4 3.4l1.06 1.06M11.54 11.54l1.06 1.06M3.4 12.6l1.06-1.06M11.54 4.46l1.06-1.06"/></svg>`,
  dark: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12.75 10.2A5.25 5.25 0 1 1 5.8 3.25 4.25 4.25 0 0 0 12.75 10.2z"/></svg>`,
}
for (const preference of PALETTES) ICONS[preference] = swatchIcon(preference)

const LABELS = {
  system: 'System',
  light: 'Light',
  dark: 'Dark',
  nordic: 'Nordic',
  synthwave: 'Synthwave',
  sage: 'Sage',
  classic: 'Classic',
}

function titleFor(preference) {
  return preference === 'system' ? 'Theme: System (follows OS)' : `Theme: ${LABELS[preference]}`
}

let currentPreference = 'system'
let popoverOpen = false

export function normalizePreference(value) {
  return PREFERENCES.includes(value) ? value : 'system'
}

// The value for `data-theme` on <html>: a named palette as is, otherwise
// light or dark from the window's current (OS or forced) theme.
export function resolveTheme(preference, dark) {
  const pref = normalizePreference(preference)
  if (PALETTES.includes(pref)) return pref
  if (pref === 'light' || pref === 'dark') return pref
  return dark ? 'dark' : 'light'
}

function applyThemeInfo(info) {
  currentPreference = normalizePreference(info?.preference)
  document.documentElement.dataset.theme = resolveTheme(currentPreference, info?.dark)
  updateThemeButton()
  renderThemePopover()
}

export async function initTheme() {
  updateThemeButton()
  try {
    const info = await window.nativeAPI.getTheme()
    applyThemeInfo(info)
  } catch (err) {
    console.error(err)
    applyThemeInfo({
      preference: 'system',
      dark: window.matchMedia('(prefers-color-scheme: dark)').matches,
    })
  }

  window.nativeAPI.onThemeUpdated(applyThemeInfo)
  updateThemeButton()

  const pop = document.getElementById('theme-popover')
  if (pop) {
    pop.addEventListener('click', onPopoverClick)
  }
}

function ensureThemeButton() {
  const host = document.getElementById('titlebar-actions')
  if (!host) return null
  let btn = document.getElementById('theme-btn')
  if (btn) return btn
  btn = document.createElement('button')
  btn.id = 'theme-btn'
  btn.type = 'button'
  btn.className = 'titlebar-btn'
  btn.dataset.action = 'theme'
  btn.setAttribute('aria-haspopup', 'menu')
  btn.addEventListener('click', (e) => {
    e.stopPropagation()
    toggleThemePopover(btn)
  })
  host.appendChild(btn)
  return btn
}

export function updateThemeButton() {
  const btn = ensureThemeButton()
  if (!btn) return
  btn.innerHTML = PALETTES.includes(currentPreference) ? PALETTE_ICON : ICONS[currentPreference]
  btn.title = titleFor(currentPreference)
  btn.setAttribute('aria-label', titleFor(currentPreference))
  btn.setAttribute('aria-expanded', popoverOpen ? 'true' : 'false')
}

export function toggleThemePopover(anchorBtn) {
  if (popoverOpen) {
    closeThemePopover()
    return
  }
  renderThemePopover()
  const pop = document.getElementById('theme-popover')
  if (!pop || !anchorBtn) return
  const rect = anchorBtn.getBoundingClientRect()
  pop.hidden = false
  const width = pop.offsetWidth || 180
  pop.style.top = rect.bottom + 4 + 'px'
  pop.style.left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)) + 'px'
  popoverOpen = true
  updateThemeButton()
  setTimeout(() => {
    document.addEventListener('mousedown', onDocMouseDown, { once: true })
  }, 0)
}

export function closeThemePopover() {
  const pop = document.getElementById('theme-popover')
  if (pop) pop.hidden = true
  popoverOpen = false
  updateThemeButton()
}

export function isThemePopoverOpen() {
  return popoverOpen
}

function onDocMouseDown(e) {
  const pop = document.getElementById('theme-popover')
  if (pop && (pop.contains(e.target) || e.target.closest('#theme-btn'))) {
    document.addEventListener('mousedown', onDocMouseDown, { once: true })
    return
  }
  closeThemePopover()
}

function onPopoverClick(e) {
  const option = e.target.closest('[data-theme-pref]')
  if (!option) return
  const preference = normalizePreference(option.dataset.themePref)
  setPreference(preference)
  closeThemePopover()
}

async function setPreference(preference) {
  try {
    const info = await window.nativeAPI.setTheme(preference)
    applyThemeInfo(info)
  } catch (err) {
    console.error(err)
  }
}

function renderThemePopover() {
  const pop = document.getElementById('theme-popover')
  if (!pop) return
  pop.innerHTML = ''
  pop.setAttribute('role', 'menu')
  pop.setAttribute('aria-label', 'Theme')
  for (const preference of PREFERENCES) {
    if (preference === PALETTES[0]) {
      const sep = document.createElement('div')
      sep.className = 'theme-separator'
      sep.setAttribute('role', 'separator')
      pop.appendChild(sep)
    }
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'theme-option'
    btn.dataset.themePref = preference
    btn.setAttribute('role', 'menuitemradio')
    btn.setAttribute('aria-checked', preference === currentPreference ? 'true' : 'false')
    const selected = preference === currentPreference
    btn.innerHTML = `<span class="theme-option-icon">${ICONS[preference]}</span><span class="theme-option-label">${LABELS[preference]}</span><span class="theme-option-check" aria-hidden="true">${selected ? '✓' : ''}</span>`
    if (preference === 'system') {
      btn.title = 'Follow the operating system light or dark setting'
    }
    pop.appendChild(btn)
  }
}
