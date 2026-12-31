import { appState, dispatch } from './state.js'
import { openFile, save, saveAs, closeFile, printDocument } from './pdf-engine.js'
import { exitPlacementMode, isPlacing } from './signature.js'
import { deleteSelectedPages, rotateSelected, insertPdfFile } from './toolbar.js'
import { toggleSidebar } from './sidebar.js'
import { moveSelectedBy, moveSelectedToStart, moveSelectedToEnd } from './page-order.js'
import { isOrganizerOpen, openOrganizer, closeOrganizer, openMovePagesDialog, closeMovePagesDialog, isMovePagesDialogOpen } from './organizer.js'
import { textSelectionIsActive, textSelectionIsNonCollapsed, selectAllTextInActiveLayer } from './preview.js'
import { openFindBar, closeFindBar, isFindBarOpen } from './search.js'
import { closeThemePopover, isThemePopoverOpen } from './theme.js'
import { closeAboutModal, isAboutModalOpen } from './about.js'
import { closeFeedbackModal, isFeedbackModalOpen } from './feedback.js'
import { closeShortcutsModal, isShortcutsModalOpen } from './shortcuts-help.js'
import { closeMenu, isMenuOpen } from './menubar.js'
import { getActiveTool, setTool } from './markup.js'
import { applyHighlightFromSelection, hideAnnotatePopover, isAnnotatePopoverOpen } from './annotate.js'
import { isPasswordPromptOpen, isSignaturesPanelOpen } from './security-ui.js'

export function initShortcuts() {
  document.addEventListener('keydown', onKeyDown)
  // Suppress the WebView2 default context menu (Back / Reload / Inspect). The thumbnail list
  // shows its own native menu from its own handler (which already called preventDefault);
  // elsewhere, a native menu with only "Copy" is offered when text is selected.
  document.addEventListener('contextmenu', async (e) => {
    const handled = e.defaultPrevented
    e.preventDefault()
    if (handled) return
    const text = window.getSelection()?.toString() ?? ''
    if (!text) return
    const choice = await window.nativeAPI.showContextMenu(['Copy'])
    if (choice !== 'Copy') return
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      document.execCommand('copy')
    }
  })
  // Stop Chromium from zooming the whole window; preview handles Ctrl/Cmd+wheel itself.
  document.addEventListener('wheel', (e) => {
    if (e.ctrlKey || e.metaKey) e.preventDefault()
  }, { passive: false })
}

function isTypingTarget(el) {
  if (!el) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
}

function modalIsOpen() {
  const m = document.getElementById('modal-backdrop')
  const e = document.getElementById('error-modal-backdrop')
  return (m && !m.hidden) || (e && !e.hidden) || isAboutModalOpen() || isShortcutsModalOpen() || isFeedbackModalOpen() ||
    isPasswordPromptOpen() || isSignaturesPanelOpen() || isMovePagesDialogOpen()
}

async function onKeyDown(e) {
  const mod = e.metaKey || e.ctrlKey
  // WebView2 reloads the page on F5 / Ctrl+R / Ctrl+Shift+R, which would drop the open document.
  if (e.key === 'F5' || (mod && (e.key === 'r' || e.key === 'R'))) {
    e.preventDefault()
    return
  }
  if (mod && !e.shiftKey && (e.key === 'f' || e.key === 'F')) {
    e.preventDefault()
    if (!modalIsOpen()) openFindBar()
    return
  }
  if (e.key === 'Escape' && isFindBarOpen()) {
    e.preventDefault()
    closeFindBar()
    return
  }
  if (isTypingTarget(e.target)) return

  if (appState.loading) {
    if (mod) e.preventDefault()
    return
  }

  if (mod && !e.shiftKey && (e.key === 'o' || e.key === 'O')) {
    e.preventDefault()
    await openFile()
    return
  }
  if (mod && !e.shiftKey && (e.key === 's' || e.key === 'S')) {
    e.preventDefault()
    if (appState.filePath) await save()
    return
  }
  if (mod && e.shiftKey && (e.key === 's' || e.key === 'S')) {
    e.preventDefault()
    if (appState.filePath) await saveAs()
    return
  }
  if (mod && !e.shiftKey && (e.key === 'w' || e.key === 'W')) {
    e.preventDefault()
    if (modalIsOpen()) return
    if (appState.filePath) await closeFile()
    else await window.nativeAPI.closeWindow()
    return
  }
  if (mod && !e.shiftKey && (e.key === 'i' || e.key === 'I')) {
    e.preventDefault()
    if (appState.filePath && !modalIsOpen()) await insertPdfFile()
    return
  }
  if (mod && e.shiftKey && (e.key === 'o' || e.key === 'O')) {
    e.preventDefault()
    if (modalIsOpen()) return
    if (isOrganizerOpen()) closeOrganizer()
    else openOrganizer()
    return
  }
  if (mod && !e.shiftKey && !e.altKey && (e.key === 'b' || e.key === 'B')) {
    e.preventDefault()
    // The Organize view covers the sidebar, so a toggle there would go unseen.
    if (!modalIsOpen() && !isOrganizerOpen()) toggleSidebar()
    return
  }
  if (mod && !e.shiftKey && (e.key === 'm' || e.key === 'M')) {
    e.preventDefault()
    if (appState.filePath && !modalIsOpen()) openMovePagesDialog()
    return
  }
  // Alt+arrows move the selected pages (one place, or to the start / end).
  if (e.altKey && !mod && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
    e.preventDefault()
    if (!appState.filePath || modalIsOpen()) return
    if (e.key === 'Home') moveSelectedToStart()
    else if (e.key === 'End') moveSelectedToEnd()
    else moveSelectedBy(e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 1)
    return
  }
  if (mod && !e.shiftKey && (e.key === 'p' || e.key === 'P')) {
    e.preventDefault()
    if (appState.filePath) await printDocument()
    return
  }
  if (mod && !e.shiftKey && (e.key === 'z' || e.key === 'Z')) {
    e.preventDefault()
    dispatch({ type: 'UNDO' })
    return
  }
  if ((mod && e.shiftKey && (e.key === 'z' || e.key === 'Z')) || (mod && (e.key === 'y' || e.key === 'Y'))) {
    e.preventDefault()
    dispatch({ type: 'REDO' })
    return
  }
  if (mod && !e.shiftKey && (e.key === 'h' || e.key === 'H')) {
    e.preventDefault()
    if (!modalIsOpen()) applyHighlightFromSelection()
    return
  }
  if (e.key === 'Delete' || e.key === 'Backspace') {
    if (modalIsOpen()) return
    if (appState.selectedAnnotation) {
      e.preventDefault()
      dispatch({ type: 'DELETE_ANNOTATION', id: appState.selectedAnnotation })
      return
    }
    if (appState.selectedSig) {
      e.preventDefault()
      dispatch({ type: 'DELETE_SIGNATURE', id: appState.selectedSig })
      return
    }
    if (textSelectionIsNonCollapsed()) return
    e.preventDefault()
    deleteSelectedPages()
    return
  }
  if (e.key === 'Escape') {
    e.preventDefault()
    if (isAnnotatePopoverOpen()) {
      hideAnnotatePopover()
      window.getSelection()?.removeAllRanges()
      return
    }
    if (isThemePopoverOpen()) {
      closeThemePopover()
      return
    }
    if (isMenuOpen()) {
      closeMenu()
      return
    }
    if (isShortcutsModalOpen()) {
      closeShortcutsModal()
      return
    }
    if (isFeedbackModalOpen()) {
      closeFeedbackModal()
      return
    }
    if (isAboutModalOpen()) {
      closeAboutModal()
      return
    }
    if (isMovePagesDialogOpen()) {
      closeMovePagesDialog()
      return
    }
    if (getActiveTool()) {
      setTool(null)
      return
    }
    if (isPlacing()) {
      exitPlacementMode()
      return
    }
    if (appState.selectedSig) {
      dispatch({ type: 'SET_SELECTED_SIG', id: null })
      return
    }
    if (appState.selectedAnnotation) {
      dispatch({ type: 'SET_SELECTED_ANNOTATION', id: null })
      return
    }
    if (isOrganizerOpen() && !modalIsOpen()) {
      closeOrganizer()
      return
    }
    if (modalIsOpen()) {
      const m = document.getElementById('modal-backdrop')
      if (m && !m.hidden) m.hidden = true
      const er = document.getElementById('error-modal-backdrop')
      if (er && !er.hidden) er.hidden = true
    }
    return
  }
  if (e.key === 'PageDown' || e.key === 'PageUp') {
    if (modalIsOpen()) return
    const pane = document.getElementById('preview-pane')
    if (!pane || !appState.filePath) return
    e.preventDefault()
    const dir = e.key === 'PageDown' ? 1 : -1
    pane.scrollBy({ top: dir * pane.clientHeight * 0.9, behavior: 'auto' })
    return
  }
  // In the organizer grid, Left / Right step through pages like Up / Down.
  if (e.key === 'ArrowUp' || (e.key === 'ArrowLeft' && isOrganizerOpen())) {
    if (appState.focusedPage > 0) {
      e.preventDefault()
      const next = appState.focusedPage - 1
      dispatch({ type: 'SET_FOCUSED_PAGE', page: next })
      if (!e.shiftKey) dispatch({ type: 'SET_SELECTED_PAGES', pages: new Set([next]) })
    }
    return
  }
  if (e.key === 'ArrowDown' || (e.key === 'ArrowRight' && isOrganizerOpen())) {
    if (appState.focusedPage < appState.pages.length - 1) {
      e.preventDefault()
      const next = appState.focusedPage + 1
      dispatch({ type: 'SET_FOCUSED_PAGE', page: next })
      if (!e.shiftKey) dispatch({ type: 'SET_SELECTED_PAGES', pages: new Set([next]) })
    }
    return
  }
  if (mod && (e.key === 'a' || e.key === 'A')) {
    if (textSelectionIsActive() && selectAllTextInActiveLayer()) {
      e.preventDefault()
      return
    }
    if (appState.pages.length === 0) return
    e.preventDefault()
    const all = new Set()
    for (let i = 0; i < appState.pages.length; i++) all.add(i)
    dispatch({ type: 'SET_SELECTED_PAGES', pages: all })
    return
  }
  if (e.key === '[') {
    if (appState.pages.length === 0) return
    e.preventDefault()
    rotateSelected(-90)
    return
  }
  if (e.key === ']') {
    if (appState.pages.length === 0) return
    e.preventDefault()
    rotateSelected(90)
    return
  }
}
