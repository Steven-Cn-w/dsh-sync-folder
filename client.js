/**
 * dsh-sync-folder — browser half.
 *
 * Adds 「上传」「同步」「设置」 next to the workspace/session title
 * (conversation.session.header.actions) and small modals in shell.overlay for
 * the sync-folder path, per-operation session selection, and results.
 */
window.__ModuleLoader__.load({
  id: 'dsh-sync-folder',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState } = React
    const NS = 'sync-folder'
    const ROUTE = '/sync-folder'

    const ZH = {
      upload: '上传',
      sync: '同步',
      settings: '设置',
      busy: '处理中…',
      'busy.title': '请稍候',
      'busy.hint': '操作完成前请不要关闭窗口或切换会话。',
      'busy.upload': '正在上传会话…',
      'busy.sync': '正在同步会话…',
      'busy.plan': '正在读取会话列表…',
      'settings.title': '同步文件夹',
      'settings.hint': '选本机同步文件夹（也可以直接改路径）。点上传或同步后可选择会话；上传打包进同步文件夹，同步从里面导入别的电脑的包。',
      'settings.placeholder': '例如 D:\\Sync\\DSH-sync',
      'settings.pick': '选择文件夹…',
      'settings.picking': '选择中…',
      'settings.noFolder': '还没有设置同步文件夹，先选一个',
      'settings.save': '保存',
      'settings.cancel': '取消',
      'settings.saving': '保存中…',
      'result.title': '同步文件夹',
      'result.close': '关闭',
      'result.closeReload': '关闭并刷新页面',
      'result.reloadNote': '有会话被覆盖或合并，关闭后页面会刷新以显示最新内容。',
      'result.upload': '{file} · {count} 个会话 · {size}',
      'result.uploadReplaced': '{file} · {count} 个会话 · {size}（已覆盖原有备份）',
      'result.uploadAttachments': '已打包附件：{count} 个 · {size}',
      'result.attachmentsMissing': '注意：本机缺少 {count} 个被会话引用的附件对象，未打包（只影响本来就已缺失的旧附件）',
      'result.uploadDeliverables': '已打包成果文件：{count} 个 · {size}',
      'result.deliverablesMissing': '注意：有 {count} 个成果文件未打包（本机找不到、不可读或超过大小上限）',
      'result.deliverablesNone': '已勾选同步成果文件，但所选会话没有可打包的成果文件',
      'result.deleted': '已删除原包',
      'result.kept': '有失败项，原包保留',
      'result.keptUnselected': '还有 {count} 个未选择的会话，原包保留',
      'result.counts': '新建 {imported} · 覆盖 {overwritten} · 合并 {merged} · 相同 {identical} · 失败 {failed}',
      'result.attachments': '附件 {total} 个：新增 {imported} · 已存在 {existing}',
      'result.deliverables': '成果文件 {total} 个：新增 {imported} · 覆盖 {overwritten} · 已存在 {existing}',
      'result.skippedPackages': '跳过的包：',
      'result.failure': '{id}: {reason}',
      'result.skipped': '{file}: {message}',
      'result.configSaved': '已保存同步文件夹：{folder}',
      'result.noChanges': '没有可处理的包',
      'result.failed': '操作失败',
      'result.deleteError': '删除原包失败：{message}',
      'select.uploadTitle': '选择要上传的会话',
      'select.syncTitle': '选择要同步的会话',
      'select.uploadHint': '只打包勾选的会话及它们引用的附件。上传会覆盖本机此工作区原有的同步包，未选的会话不会进入新包。',
      'select.syncHint': '只处理勾选的会话及它们引用的附件；未选的会话会留在原包里，原包不会删除。',
      'select.deliverables': '同步成果文件',
      'select.deliverablesHint': '同时打包所选会话的成果文件（deliverables/presented 里列出的文件）；同步时自动导入本机工作区。',
      'select.all': '全选',
      'select.none': '全不选',
      'select.selected': '已选 {count} / {total} 个',
      'select.empty.upload': '当前工作区没有可上传的会话',
      'select.empty.sync': '没有找到可同步的会话（或没有其他电脑的包）',
      'select.confirm.upload': '上传所选 {count} 个',
      'select.confirm.sync': '同步所选 {count} 个',
      'select.untitled': '未命名会话',
      'select.child': '子会话',
      'select.action.create': '新建',
      'select.action.overwrite': '覆盖本机',
      'select.action.merge': '合并历史（两边分叉）',
      'select.action.newid': '另存为新会话（本机较新）',
      'select.action.identical': '已一致',
      'select.action.skip-live': '本机打开中，不能修改',
      'select.action.skip-format': '格式需迁移，不能修改',
      'select.action.failed': '预检失败',
      'select.cancel': '取消',
    }
    const EN = {
      upload: 'Upload',
      sync: 'Sync',
      settings: 'Settings',
      busy: 'Working…',
      'busy.title': 'Please wait',
      'busy.hint': 'Do not close the window or switch sessions while this is running.',
      'busy.upload': 'Uploading sessions…',
      'busy.sync': 'Syncing sessions…',
      'busy.plan': 'Loading sessions…',
      'settings.title': 'Sync folder',
      'settings.hint': 'Choose the local sync folder (or edit the path directly). After clicking Upload or Sync you can choose sessions; Upload packs them into the folder, Sync imports packs from other computers.',
      'settings.placeholder': 'e.g. D:\\Sync\\DSH-sync',
      'settings.pick': 'Choose folder…',
      'settings.picking': 'Choosing…',
      'settings.noFolder': 'No sync folder yet — choose one first',
      'settings.save': 'Save',
      'settings.cancel': 'Cancel',
      'settings.saving': 'Saving…',
      'result.title': 'Sync folder',
      'result.close': 'Close',
      'result.closeReload': 'Close and reload',
      'result.reloadNote': 'Some sessions were overwritten or merged. Close this dialog to reload and see the new content.',
      'result.upload': '{file} · {count} sessions · {size}',
      'result.uploadReplaced': '{file} · {count} sessions · {size} (replaced existing backup)',
      'result.uploadAttachments': 'Attachments packed: {count} · {size}',
      'result.attachmentsMissing': 'Note: {count} referenced attachment objects are missing locally and were not packed (only pre-existing missing attachments are affected)',
      'result.uploadDeliverables': 'Deliverables packed: {count} · {size}',
      'result.deliverablesMissing': 'Note: {count} deliverable file(s) were not packed (missing, unreadable, or over the size limit)',
      'result.deliverablesNone': 'Deliverables sync is checked, but the selected sessions have no packable deliverables',
      'result.deleted': 'Source pack deleted',
      'result.kept': 'Kept the pack because some items failed',
      'result.keptUnselected': '{count} unselected session(s) remain — kept the pack',
      'result.counts': 'new {imported} · overwritten {overwritten} · merged {merged} · same {identical} · failed {failed}',
      'result.attachments': 'Attachments {total}: new {imported} · already present {existing}',
      'result.deliverables': 'Deliverables {total}: new {imported} · overwritten {overwritten} · already present {existing}',
      'result.skippedPackages': 'Skipped packs:',
      'result.failure': '{id}: {reason}',
      'result.skipped': '{file}: {message}',
      'result.configSaved': 'Sync folder saved: {folder}',
      'result.noChanges': 'Nothing to process',
      'result.failed': 'Operation failed',
      'result.deleteError': 'Could not delete the source pack: {message}',
      'select.uploadTitle': 'Choose sessions to upload',
      'select.syncTitle': 'Choose sessions to sync',
      'select.uploadHint': 'Only the checked sessions and their referenced attachments are packed. Upload overwrites the existing pack for this workspace on this computer; unselected sessions are not included.',
      'select.syncHint': 'Only the checked sessions and their referenced attachments are processed. Unselected sessions stay in the pack, and the pack is kept.',
      'select.deliverables': 'Sync deliverables',
      'select.deliverablesHint': 'Also pack the presented deliverable files listed in the selected sessions; sync imports them into the local workspace.',
      'select.all': 'Select all',
      'select.none': 'Select none',
      'select.selected': '{count} of {total} selected',
      'select.empty.upload': 'No sessions available to upload in this workspace',
      'select.empty.sync': 'No sessions to sync (or no pack from another computer)',
      'select.confirm.upload': 'Upload {count} selected',
      'select.confirm.sync': 'Sync {count} selected',
      'select.untitled': 'Untitled session',
      'select.child': 'subagent',
      'select.action.create': 'new',
      'select.action.overwrite': 'overwrite local',
      'select.action.merge': 'merge history (branches diverged)',
      'select.action.newid': 'save as new session (local newer)',
      'select.action.identical': 'already identical',
      'select.action.skip-live': 'open locally; cannot modify',
      'select.action.skip-format': 'needs migration; cannot modify',
      'select.action.failed': 'preflight failed',
      'select.cancel': 'Cancel',
    }

    const CSS = [
      '.dshsf-btn{display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 8px;border:0;border-radius:6px;background:transparent;',
      'color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}',
      '.dshsf-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.dshsf-btn:disabled{opacity:.5;cursor:default}',
      '.dshsf-busy{font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dshsf-busy-row{display:flex;align-items:center;gap:10px;margin-top:14px;font-size:13px}',
      '.dshsf-spinner{width:18px;height:18px;flex:none;border:2px solid var(--dsw-alias-border-l2);border-top-color:#2563eb;border-radius:50%;',
      'animation:dshsf-spin .8s linear infinite}',
      '@keyframes dshsf-spin{to{transform:rotate(360deg)}}',
      '.dshsf-backdrop{position:fixed;inset:0;z-index:80;display:flex;align-items:center;justify-content:center;',
      'background:color-mix(in srgb,#000 32%,transparent);padding:24px}',
      '.dshsf-dialog{width:min(560px,100%);max-height:calc(100vh - 48px);overflow:auto;box-sizing:border-box;padding:18px 18px 14px;',
      'border-radius:12px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);',
      'box-shadow:0 18px 48px color-mix(in srgb,#000 28%,transparent);color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5}',
      '.dshsf-head{display:flex;align-items:center;justify-content:space-between;gap:12px}',
      '.dshsf-title{font-size:15px;font-weight:600}',
      '.dshsf-close{width:26px;height:26px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);',
      'font-size:18px;line-height:1;cursor:pointer}',
      '.dshsf-close:hover{background:var(--dsw-alias-bg-layer-2)}',
      '.dshsf-hint{margin:8px 0 12px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dshsf-input{width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);',
      'background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px}',
      '.dshsf-pathrow{display:flex;gap:8px;align-items:center}',
      '.dshsf-pathrow .dshsf-input{flex:1;min-width:0}',
      '.dshsf-actions{display:flex;gap:8px;justify-content:flex-end;margin-top:14px}',
      '.dshsf-primary{height:30px;padding:0 14px;border:0;border-radius:8px;background:#2563eb;color:#fff;font:inherit;font-size:13px;cursor:pointer}',
      '.dshsf-primary:disabled{opacity:.5;cursor:default}',
      '.dshsf-secondary{height:30px;padding:0 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;',
      'color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;cursor:pointer}',
      '.dshsf-lines{margin:10px 0 0;padding:0;list-style:none}',
      '.dshsf-line{padding:4px 0;border-bottom:1px solid var(--dsw-alias-border-l2);word-break:break-word}',
      '.dshsf-line:last-child{border-bottom:0}',
      '.dshsf-line.is-error{color:var(--dsw-alias-state-error-primary,#dc2626)}',
      '.dshsf-note{margin-top:10px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dshsf-error{margin-top:8px;font-size:12px;color:var(--dsw-alias-state-error-primary,#dc2626)}',
      '.dshsf-toolbar{display:flex;align-items:center;gap:8px;margin:8px 0}',
      '.dshsf-toolbar .dshsf-secondary{height:26px;padding:0 10px;font-size:12px}',
      '.dshsf-count{margin-left:auto;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dshsf-list{max-height:min(46vh,420px);overflow:auto;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;margin:8px 0;padding:4px}',
      '.dshsf-row{display:flex;align-items:flex-start;gap:8px;padding:7px 8px;border-radius:6px;cursor:pointer}',
      '.dshsf-row:hover{background:var(--dsw-alias-bg-layer-2)}',
      '.dshsf-row.is-disabled{opacity:.55;cursor:default}',
      '.dshsf-row.is-child{padding-left:24px}',
      '.dshsf-row input[type=checkbox]{margin:2px 0 0;flex:none}',
      '.dshsf-row-main{min-width:0;flex:1}',
      '.dshsf-row-title{font-size:13px;line-height:1.45;word-break:break-word}',
      '.dshsf-row-sub{font-size:11px;line-height:1.4;color:var(--dsw-alias-label-secondary);margin-top:2px;word-break:break-all}',
      '.dshsf-deliverables-row{display:flex;align-items:flex-start;gap:8px;padding:8px 10px;margin:8px 0;border:1px solid var(--dsw-alias-border-l2);',
      'border-radius:8px;cursor:pointer}',
      '.dshsf-deliverables-row:hover{background:var(--dsw-alias-bg-layer-2)}',
      '.dshsf-deliverables-row input[type=checkbox]{margin:2px 0 0;flex:none}',
    ].join('')

    /* ------------------------------------------------------------------ */

    let snapshot = {
      busy: false,
      busyOp: null,
      dialog: null,
      result: null,
      needsReload: false,
      settingsFolder: '',
      settingsError: '',
      settingsLoading: false,
      saving: false,
      picking: false,
      planOp: null,
      planSessionId: '',
      plan: null,
      selection: {},
      includeDeliverables: true,
    }
    let pickDirectory = null
    const listeners = new Set()
    function setSnapshot(patch) {
      snapshot = { ...snapshot, ...patch }
      for (const listener of listeners) listener()
    }
    function subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
    function getSnapshot() { return snapshot }
    function useSnapshot() { return React.useSyncExternalStore(subscribe, getSnapshot) }

    function errorMessage(error) {
      return error && typeof error.message === 'string' ? error.message : String(error)
    }
    function sizeLabel(bytes) {
      const n = Number(bytes) || 0
      if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`
      if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
      return `${n} B`
    }
    function selectionKey(op, item) {
      return op === 'upload' ? String(item.id) : `${item.file}::${item.id}`
    }

    async function postJson(op, body) {
      const response = await fetch(`${ROUTE}/${op}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      })
      let json
      try { json = await response.json() } catch { throw new Error('响应不是合法 JSON') }
      return json
    }

    async function getJson(path) {
      const response = await fetch(`${ROUTE}/${path}`)
      let json
      try { json = await response.json() } catch { throw new Error('响应不是合法 JSON') }
      return json
    }

    async function startOperation(op, sessionId) {
      if (snapshot.busy) return
      setSnapshot({ busy: true, busyOp: 'plan', dialog: 'busy', result: null, needsReload: false })
      try {
        const json = await getJson(`plan?op=${encodeURIComponent(op)}&sessionId=${encodeURIComponent(sessionId)}`)
        if (json && json.ok === false && json.code === 'no-folder') {
          setSnapshot({
            busy: false,
            busyOp: null,
            dialog: 'settings',
            settingsLoading: false,
            settingsFolder: '',
            settingsError: json.message || '',
          })
          return
        }
        if (!json?.ok) {
          setSnapshot({
            busy: false,
            busyOp: null,
            dialog: 'result',
            result: json && typeof json === 'object' ? json : { ok: false, message: '读取会话列表失败' },
            needsReload: false,
          })
          return
        }
        setSnapshot({
          busy: false,
          busyOp: null,
          dialog: 'select',
          planOp: op,
          planSessionId: sessionId,
          plan: json,
          selection: {},
          includeDeliverables: true,
          needsReload: false,
        })
      } catch (error) {
        setSnapshot({ busy: false, busyOp: null, dialog: 'result', result: { ok: false, message: errorMessage(error) }, needsReload: false })
      }
    }

    async function confirmOperation() {
      if (snapshot.busy) return
      const op = snapshot.planOp
      const sessionId = snapshot.planSessionId
      const items = Array.isArray(snapshot.plan?.items) ? snapshot.plan.items : []
      const chosen = items.filter((item) => snapshot.selection[selectionKey(op, item)] === true)
      if (chosen.length === 0) return
      const body = op === 'upload'
        ? { sessionId, sessionIds: chosen.map((item) => item.id), includeDeliverables: snapshot.includeDeliverables === true }
        : { sessionId, selection: chosen.map((item) => ({ file: item.file, id: item.id })) }
      setSnapshot({ busy: true, busyOp: op, dialog: 'busy', result: null, needsReload: false })
      try {
        const json = await postJson(op, body)
        if (json && json.ok === false && json.code === 'no-folder') {
          setSnapshot({
            busy: false,
            busyOp: null,
            dialog: 'settings',
            settingsLoading: false,
            settingsFolder: '',
            settingsError: json.message || '',
          })
          return
        }
        setSnapshot({
          busy: false,
          busyOp: null,
          dialog: 'result',
          result: json,
          needsReload: op === 'sync' && json?.reload === true,
        })
      } catch (error) {
        setSnapshot({ busy: false, busyOp: null, dialog: 'result', result: { ok: false, message: errorMessage(error) }, needsReload: false })
      }
    }

    async function openSettings(sessionId, notice) {
      setSnapshot({
        dialog: 'settings', settingsLoading: true, settingsError: typeof notice === 'string' ? notice : '',
        saving: false, picking: false,
      })
      try {
        const response = await fetch(`${ROUTE}/status?sessionId=${encodeURIComponent(sessionId)}`)
        const json = await response.json()
        if (!json?.ok) throw new Error(json?.message || '读取设置失败')
        setSnapshot({ settingsLoading: false, settingsFolder: json.folder || '' })
      } catch (error) {
        setSnapshot({ settingsLoading: false, settingsFolder: '', settingsError: snapshot.settingsError || errorMessage(error) })
      }
    }

    async function chooseFolder() {
      if (snapshot.saving || snapshot.picking) return
      if (typeof pickDirectory !== 'function') {
        setSnapshot({ settingsError: '目录选择器不可用，请直接填路径' })
        return
      }
      setSnapshot({ picking: true, settingsError: '' })
      try {
        const picked = await pickDirectory()
        if (typeof picked === 'string' && picked !== '') setSnapshot({ picking: false, settingsFolder: picked })
        else setSnapshot({ picking: false })
      } catch (error) {
        setSnapshot({ picking: false, settingsError: errorMessage(error) })
      }
    }

    async function saveFolder() {
      if (snapshot.saving) return
      setSnapshot({ saving: true, settingsError: '' })
      try {
        const json = await postJson('config', { folder: snapshot.settingsFolder })
        if (!json?.ok) throw new Error(json?.message || '保存失败')
        setSnapshot({
          saving: false,
          dialog: 'result',
          result: { ok: true, kind: 'config', folder: json.folder },
          needsReload: false,
        })
      } catch (error) {
        setSnapshot({ saving: false, settingsError: errorMessage(error) })
      }
    }

    function closeDialog() {
      if (snapshot.dialog === 'busy') return
      const reload = snapshot.needsReload
      setSnapshot({ dialog: null, needsReload: false, plan: null, planOp: null, planSessionId: '', selection: {} })
      if (reload) window.location.reload()
    }

    /* ------------------------------------------------------------------ */

    function Icon({ d }) {
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      }, h('path', { d }))
    }

    function HeaderActions({ sessionId, t }) {
      const s = useSnapshot()
      return h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 2 } },
        h('button', {
          type: 'button', className: 'dshsf-btn', disabled: s.busy, title: t('upload'),
          'aria-label': t('upload'), onClick: () => startOperation('upload', sessionId),
        }, h(Icon, { d: 'M12 16V4m0 0L7 9m5-5l5 5M4 20h16' }), h('span', null, t('upload'))),
        h('button', {
          type: 'button', className: 'dshsf-btn', disabled: s.busy, title: t('sync'),
          'aria-label': t('sync'), onClick: () => startOperation('sync', sessionId),
        }, h(Icon, { d: 'M4 12a8 8 0 0 1 14-5m2 5a8 8 0 0 1-14 5M18 3v4h-4M6 21v-4h4' }), h('span', null, t('sync'))),
        h('button', {
          type: 'button', className: 'dshsf-btn', disabled: s.busy, title: t('settings'),
          'aria-label': t('settings'), onClick: () => openSettings(sessionId),
        }, h(Icon, { d: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19 12a7 7 0 0 0-.1-1l2-1.5-2-3.5-2.3.9a7 7 0 0 0-1.7-1L14.5 3h-5l-.4 2.9a7 7 0 0 0-1.7 1L5 6 3 9.5 5 11a7 7 0 0 0 0 2l-2 1.5L5 18l2.4-1a7 7 0 0 0 1.7 1l.4 3h5l.4-3a7 7 0 0 0 1.7-1L19 18l2-3.5-2-1.5a7 7 0 0 0 0-1z' })),
        s.busy ? h('span', { className: 'dshsf-busy' }, t('busy')) : null,
      )
    }

    function resultLines(result, t) {
      const lines = []
      if (!result) return lines
      if (!result.ok) {
        lines.push({ key: 'error', text: result.message || t('result.failed'), error: true })
        return lines
      }
      if (result.kind === 'config') {
        lines.push({ key: 'config', text: t('result.configSaved', { folder: result.folder || '' }) })
        return lines
      }
      if (typeof result.fileName === 'string') {
        lines.push({ key: 'upload', text: t(result.replaced ? 'result.uploadReplaced' : 'result.upload', { file: result.fileName, count: result.sessionCount ?? 0, size: sizeLabel(result.bytes) }) })
        if (Number(result.attachmentCount) > 0) {
          lines.push({ key: 'upload-attachments', text: t('result.uploadAttachments', { count: result.attachmentCount, size: sizeLabel(result.attachmentBytes) }) })
        }
        if (Number(result.missingAttachmentCount) > 0) {
          lines.push({ key: 'upload-attachments-missing', text: t('result.attachmentsMissing', { count: result.missingAttachmentCount }), error: true })
        }
        if (Number(result.deliverableCount) > 0) {
          lines.push({ key: 'upload-deliverables', text: t('result.uploadDeliverables', { count: result.deliverableCount, size: sizeLabel(result.deliverableBytes) }) })
        } else if (result.deliverablesRequested === true) {
          lines.push({ key: 'upload-deliverables-none', text: t('result.deliverablesNone') })
        }
        if (Number(result.missingDeliverableCount) > 0) {
          lines.push({ key: 'upload-deliverables-missing', text: t('result.deliverablesMissing', { count: result.missingDeliverableCount }), error: true })
        }
        return lines
      }
      const processed = Array.isArray(result.processed) ? result.processed : []
      if (processed.length === 0 && (!Array.isArray(result.skippedPackages) || result.skippedPackages.length === 0)) {
        lines.push({ key: 'none', text: t('result.noChanges') })
      }
      processed.forEach((p, i) => {
        lines.push({
          key: `pack-${i}`,
          text: p.file,
        })
        const counts = t('result.counts', {
          imported: p.imported?.length ?? 0,
          overwritten: p.overwritten?.length ?? 0,
          merged: p.merged?.length ?? 0,
          identical: p.identical?.length ?? 0,
          failed: p.failures?.length ?? 0,
        })
        lines.push({ key: `counts-${i}`, text: counts })
        if (Number(p.attachmentCount) > 0) {
          lines.push({
            key: `attachments-${i}`,
            text: t('result.attachments', {
              total: p.attachmentCount,
              imported: p.attachmentsImported ?? 0,
              existing: p.attachmentsExisting ?? 0,
            }),
          })
        }
        if (Number(p.deliverableCount) > 0) {
          lines.push({
            key: `deliverables-${i}`,
            text: t('result.deliverables', {
              total: p.deliverableCount,
              imported: p.deliverablesImported ?? 0,
              overwritten: p.deliverablesOverwritten ?? 0,
              existing: p.deliverablesExisting ?? 0,
            }),
          })
        }
        for (const f of p.failures ?? []) {
          lines.push({ key: `fail-${i}-${f.id}`, text: `✗ ${t('result.failure', { id: f.id, reason: f.reason })}`, error: true })
        }
        if (p.deleted) lines.push({ key: `del-${i}`, text: `✓ ${t('result.deleted')}` })
        else if (Number(p.unselectedCount) > 0 && (p.failures?.length ?? 0) === 0) {
          lines.push({ key: `keep-${i}`, text: t('result.keptUnselected', { count: p.unselectedCount }) })
        } else lines.push({ key: `keep-${i}`, text: t('result.kept') })
        if (typeof p.deleteError === 'string') {
          lines.push({ key: `delerr-${i}`, text: t('result.deleteError', { message: p.deleteError }), error: true })
        }
      })
      for (const sp of result.skippedPackages ?? []) {
        lines.push({ key: `skip-${sp.file}-${sp.reason}`, text: t('result.skipped', { file: sp.file, message: sp.message || sp.reason }) })
      }
      return lines
    }

    function SelectionDialog({ t }) {
      const s = useSnapshot()
      const op = s.planOp === 'sync' ? 'sync' : 'upload'
      const items = Array.isArray(s.plan?.items) ? s.plan.items : []
      const skipped = Array.isArray(s.plan?.skippedPackages) ? s.plan.skippedPackages : []
      const byKey = new Map()
      for (const item of items) byKey.set(selectionKey(op, item), item)
      const children = new Map()
      for (const item of items) {
        const key = selectionKey(op, item)
        const parentKey = op === 'upload'
          ? (typeof item.parentSession === 'string' ? item.parentSession : null)
          : (typeof item.parentSession === 'string' ? `${item.file}::${item.parentSession}` : null)
        if (!parentKey || !byKey.has(parentKey)) continue
        const list = children.get(parentKey) ?? []
        list.push(key)
        children.set(parentKey, list)
      }
      const selectableCount = items.filter((item) => item.selectable !== false).length
      const selectedCount = items.filter((item) => s.selection[selectionKey(op, item)] === true).length

      function toggle(item) {
        const key = selectionKey(op, item)
        const next = { ...s.selection }
        const want = next[key] !== true
        const visit = (node, on) => {
          const nodeKey = selectionKey(op, node)
          if (on) {
            if (node.selectable === false) return
            next[nodeKey] = true
          } else {
            delete next[nodeKey]
          }
          for (const childKey of children.get(nodeKey) ?? []) {
            const child = byKey.get(childKey)
            if (child) visit(child, on)
          }
        }
        visit(item, want)
        setSnapshot({ selection: next })
      }

      function selectAll(on) {
        const next = {}
        if (on) for (const item of items) if (item.selectable !== false) next[selectionKey(op, item)] = true
        setSnapshot({ selection: next })
      }

      const titleKey = op === 'upload' ? 'select.uploadTitle' : 'select.syncTitle'
      const hintKey = op === 'upload' ? 'select.uploadHint' : 'select.syncHint'
      const emptyKey = op === 'upload' ? 'select.empty.upload' : 'select.empty.sync'
      const confirmKey = op === 'upload' ? 'select.confirm.upload' : 'select.confirm.sync'
      const confirmDisabled = selectedCount === 0 || s.busy

      return h('div', { className: 'dshsf-backdrop', onClick: closeDialog },
        h('div', {
          className: 'dshsf-dialog', role: 'dialog', 'aria-modal': 'true',
          'aria-label': t(titleKey), onClick: (event) => event.stopPropagation(),
        },
          h('div', { className: 'dshsf-head' },
            h('div', { className: 'dshsf-title' }, t(titleKey)),
            h('button', { type: 'button', className: 'dshsf-close', onClick: closeDialog, 'aria-label': t('result.close') }, '×'),
          ),
          h('div', { className: 'dshsf-hint' }, t(hintKey)),
          items.length === 0
            ? h('div', { className: 'dshsf-note' }, t(emptyKey))
            : h('div', null,
              h('div', { className: 'dshsf-toolbar' },
                h('button', { type: 'button', className: 'dshsf-secondary', onClick: () => selectAll(true), disabled: selectableCount === 0 }, t('select.all')),
                h('button', { type: 'button', className: 'dshsf-secondary', onClick: () => selectAll(false), disabled: selectedCount === 0 }, t('select.none')),
                h('span', { className: 'dshsf-count' }, t('select.selected', { count: selectedCount, total: selectableCount })),
              ),
              h('div', { className: 'dshsf-list' },
                items.map((item) => {
                  const key = selectionKey(op, item)
                  const disabled = item.selectable === false
                  const parentKey = op === 'upload'
                    ? (typeof item.parentSession === 'string' ? item.parentSession : null)
                    : (typeof item.parentSession === 'string' ? `${item.file}::${item.parentSession}` : null)
                  const nested = parentKey !== null && byKey.has(parentKey)
                  const subParts = op === 'upload'
                    ? [item.id]
                    : [t(`select.action.${item.action}`), item.file, ...(item.message ? [item.message] : [])]
                  if (nested) subParts.push(t('select.child'))
                  return h('label', {
                    key, className: `dshsf-row${nested ? ' is-child' : ''}${disabled ? ' is-disabled' : ''}`,
                  },
                    h('input', {
                      type: 'checkbox', checked: s.selection[key] === true, disabled,
                      onChange: () => toggle(item),
                    }),
                    h('div', { className: 'dshsf-row-main' },
                      h('div', { className: 'dshsf-row-title' }, item.title || t('select.untitled')),
                      h('div', { className: 'dshsf-row-sub' }, subParts.join(' · ')),
                    ),
                  )
                }),
              ),
            ),
          op === 'upload' ? h('label', { className: 'dshsf-deliverables-row' },
            h('input', {
              type: 'checkbox', checked: s.includeDeliverables === true,
              onChange: (event) => setSnapshot({ includeDeliverables: event.target.checked === true }),
            }),
            h('div', { className: 'dshsf-row-main' },
              h('div', { className: 'dshsf-row-title' }, t('select.deliverables')),
              h('div', { className: 'dshsf-row-sub' }, t('select.deliverablesHint')),
            ),
          ) : null,
          skipped.length > 0 ? h('div', { className: 'dshsf-note' },
            skipped.map((sp) => h('div', {
              key: `skip-${sp.file}-${sp.reason}`, className: 'dshsf-error',
            }, t('result.skipped', { file: sp.file, message: sp.message || sp.reason }))),
          ) : null,
          h('div', { className: 'dshsf-actions' },
            h('button', { type: 'button', className: 'dshsf-secondary', onClick: closeDialog }, t('select.cancel')),
            h('button', {
              type: 'button', className: 'dshsf-primary', onClick: confirmOperation,
              disabled: confirmDisabled,
            }, t(confirmKey, { count: selectedCount })),
          ),
        ))
    }

    function BusyDialog({ t, op }) {
      const ref = React.useRef(null)
      React.useEffect(() => {
        if (ref.current && typeof ref.current.focus === 'function') ref.current.focus()
        const swallow = (event) => {
          if (event.key === 'Tab') event.preventDefault()
          else if (event.key.length === 1 || event.key === 'Enter' || event.key === ' ') event.preventDefault()
          event.stopPropagation()
        }
        window.addEventListener('keydown', swallow, true)
        window.addEventListener('keyup', swallow, true)
        return () => {
          window.removeEventListener('keydown', swallow, true)
          window.removeEventListener('keyup', swallow, true)
        }
      }, [])
      const opKey = op === 'upload' ? 'busy.upload' : op === 'sync' ? 'busy.sync' : 'busy.plan'
      return h('div', { className: 'dshsf-backdrop' },
        h('div', {
          ref, className: 'dshsf-dialog', tabIndex: -1, role: 'alertdialog', 'aria-modal': 'true',
          'aria-busy': 'true', 'aria-label': t('busy.title'),
        },
          h('div', { className: 'dshsf-head' },
            h('div', { className: 'dshsf-title' }, t('busy.title')),
          ),
          h('div', { className: 'dshsf-busy-row' },
            h('span', { className: 'dshsf-spinner', 'aria-hidden': true }),
            h('span', null, t(opKey)),
          ),
          h('div', { className: 'dshsf-hint' }, t('busy.hint')),
        ))
    }

    function Overlay({ t }) {
      const s = useSnapshot()
      if (s.dialog === null) return null
      if (s.dialog === 'busy') return h(BusyDialog, { t, op: s.busyOp || 'sync' })
      if (s.dialog === 'select') return h(SelectionDialog, { t })

      if (s.dialog === 'settings') {
        return h('div', { className: 'dshsf-backdrop', onClick: closeDialog },
          h('div', {
            className: 'dshsf-dialog', role: 'dialog', 'aria-modal': 'true',
            'aria-label': t('settings.title'), onClick: (event) => event.stopPropagation(),
          },
            h('div', { className: 'dshsf-head' },
              h('div', { className: 'dshsf-title' }, t('settings.title')),
              h('button', { type: 'button', className: 'dshsf-close', onClick: closeDialog, 'aria-label': t('result.close') }, '×'),
            ),
            h('div', { className: 'dshsf-hint' }, t('settings.hint')),
            h('div', { className: 'dshsf-pathrow' },
              h('input', {
                className: 'dshsf-input', type: 'text', value: s.settingsFolder,
                placeholder: t('settings.placeholder'), disabled: s.settingsLoading || s.saving || s.picking,
                onChange: (event) => setSnapshot({ settingsFolder: event.target.value }),
                onKeyDown: (event) => { if (event.key === 'Enter') saveFolder() },
              }),
              h('button', {
                type: 'button', className: 'dshsf-secondary', onClick: chooseFolder,
                disabled: s.settingsLoading || s.saving || s.picking,
              }, s.picking ? t('settings.picking') : t('settings.pick')),
            ),
            s.settingsError ? h('div', { className: 'dshsf-error' }, s.settingsError) : null,
            h('div', { className: 'dshsf-actions' },
              h('button', { type: 'button', className: 'dshsf-secondary', onClick: closeDialog, disabled: s.saving }, t('settings.cancel')),
              h('button', { type: 'button', className: 'dshsf-primary', onClick: saveFolder, disabled: s.saving || s.settingsLoading }, s.saving ? t('settings.saving') : t('settings.save')),
            ),
          ))
      }

      const lines = resultLines(s.result, t)
      return h('div', { className: 'dshsf-backdrop', onClick: closeDialog },
        h('div', {
          className: 'dshsf-dialog', role: 'dialog', 'aria-modal': 'true',
          'aria-label': t('result.title'), onClick: (event) => event.stopPropagation(),
        },
          h('div', { className: 'dshsf-head' },
            h('div', { className: 'dshsf-title' }, t('result.title')),
            h('button', { type: 'button', className: 'dshsf-close', onClick: closeDialog, 'aria-label': t('result.close') }, '×'),
          ),
          h('ul', { className: 'dshsf-lines' },
            lines.map((line) => h('li', {
              key: line.key, className: `dshsf-line${line.error ? ' is-error' : ''}`,
            }, line.text)),
          ),
          s.needsReload ? h('div', { className: 'dshsf-note' }, t('result.reloadNote')) : null,
          h('div', { className: 'dshsf-actions' },
            h('button', { type: 'button', className: 'dshsf-primary', onClick: closeDialog },
              s.needsReload ? t('result.closeReload') : t('result.close')),
          ),
        ))
    }

    return {
      inject: ['slots', 'locale', 'uiWorkspace'],
      apply(ctx) {
        pickDirectory = () => {
          const workspace = ctx.uiWorkspace ?? (typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined)
          if (!workspace || typeof workspace.pickDirectory !== 'function') {
            return Promise.reject(new Error('目录选择器不可用'))
          }
          return workspace.pickDirectory()
        }

        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-plugin-css', 'dsh-sync-folder/styles')
          style.textContent = CSS
          document.head.appendChild(style)
          return () => style.remove()
        }, 'dsh-sync-folder: styles')

        ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'dsh-sync-folder: dictionaries')

        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'sync-folder-actions',
          order: 30,
          locale: NS,
        }, HeaderActions))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'sync-folder-dialog',
          order: 75,
          locale: NS,
        }, Overlay))
      },
    }
  },
})
