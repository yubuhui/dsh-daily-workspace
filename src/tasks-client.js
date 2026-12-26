const PANEL = 'daily-temporary-tasks';
const NS = 'dailyWorkspace.tasks';
const COPY = {
  zh: {
    title: '临时任务', description: '每个任务都有独立目录。材料、工作文件和交付成果分别保存。',
    titlePlaceholder: '给这个任务起个名字', create: '新建任务', creating: '正在创建…', refresh: '刷新',
    current: '进行中的任务', archived: '已归档', empty: '还没有临时任务', emptyArchived: '还没有已归档任务',
    emptyDescription: '新建后直接进入智能体会话，无需选择项目文件夹。', loading: '正在读取任务…',
    open: '继续任务', rename: '改名', save: '保存', cancel: '取消', archive: '归档', restore: '恢复',
    files: '任务文件', inputs: '材料', work: '工作文件', outputs: '成果', root: '打开任务目录',
    folderHint: '材料放在 inputs，处理中间文件放在 work，交付文件放在 outputs。',
    usage: '创建和整理目录不调用模型。发送智能体消息时，按当前选择的模型使用额度。',
    archiveHint: '归档保留会话和文件；正在运行的任务需要先完成或自行停止。',
    close: '收起', failed: '操作未完成', errorUnavailable: '当前环境暂时无法使用临时任务服务。',
    serviceLoading: '正在连接临时任务服务…', retry: '重新连接', serviceFailed: '临时任务暂不可用，其他 DSH 功能仍可正常使用。',
  },
  en: {
    title: 'Temporary tasks', description: 'An independent folder for every task, with separate inputs, work files, and outputs.',
    titlePlaceholder: 'Name this task', create: 'New task', creating: 'Creating…', refresh: 'Refresh',
    current: 'Active tasks', archived: 'Archived', empty: 'No temporary tasks yet', emptyArchived: 'No archived tasks yet',
    emptyDescription: 'Create a task to enter an agent conversation without choosing a project folder.', loading: 'Loading tasks…',
    open: 'Continue', rename: 'Rename', save: 'Save', cancel: 'Cancel', archive: 'Archive', restore: 'Restore',
    files: 'Task files', inputs: 'Inputs', work: 'Work files', outputs: 'Outputs', root: 'Open task folder',
    folderHint: 'Keep source material in inputs, intermediate files in work, and deliverables in outputs.',
    usage: 'Creating and organizing folders uses no model. Agent messages use the selected model allowance.',
    archiveHint: 'Archiving preserves files and history. Finish or stop running tasks first.', close: 'Collapse',
    failed: 'Operation did not complete', errorUnavailable: 'The temporary task service is unavailable in this environment.',
    serviceLoading: 'Connecting to the temporary task service…', retry: 'Reconnect', serviceFailed: 'Temporary tasks are unavailable. Other Harness features remain usable.',
  },
};

const STYLE = `
.dsh-daily-tasks{height:100%;overflow:auto;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);font-size:14px}
.dsh-daily-tasks-inner{max-width:1000px;margin:0 auto;padding:32px 28px 48px}
.dsh-daily-tasks h1{font-size:25px;line-height:34px;margin:0 0 8px;font-weight:600}
.dsh-daily-tasks p{line-height:1.6;margin:6px 0;color:var(--dsw-alias-label-secondary)}
.dsh-daily-tasks button,.dsh-daily-tasks input{font:inherit}
.dsh-daily-task-new{display:flex;gap:10px;margin:24px 0 10px}
.dsh-daily-input{min-width:0;flex:1;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border-radius:10px;padding:10px 12px;outline-offset:2px}
.dsh-daily-button{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);padding:8px 12px;cursor:pointer;white-space:nowrap}
.dsh-daily-button:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-daily-button:disabled{opacity:.5;cursor:default}
.dsh-daily-button-primary{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary);font-weight:600}
.dsh-daily-task-tabs{display:flex;gap:8px;align-items:center;margin:28px 0 12px}
.dsh-daily-task-tabs button[aria-pressed=true]{color:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary)}
.dsh-daily-task-tabs .dsh-daily-refresh{margin-left:auto}
.dsh-daily-task-list{display:flex;flex-direction:column;gap:10px}
.dsh-daily-task-row{border:1px solid var(--dsw-alias-border-l2);border-radius:12px;padding:16px;background:var(--dsw-alias-bg-layer-1)}
.dsh-daily-task-heading{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.dsh-daily-task-name{font-size:16px;line-height:24px;font-weight:600;overflow-wrap:anywhere;flex:1;min-width:160px}
.dsh-daily-task-time{font-size:12px;color:var(--dsw-alias-label-tertiary);margin:5px 0 12px}
.dsh-daily-task-actions{display:flex;gap:8px;flex-wrap:wrap}
.dsh-daily-task-path{font-size:12px;overflow-wrap:anywhere;margin-top:12px;color:var(--dsw-alias-label-tertiary)}
.dsh-daily-task-sections{display:flex;gap:10px;flex-wrap:wrap;margin:12px 0}
.dsh-daily-task-sections button{flex:1;text-align:left;min-width:140px;padding:14px}
.dsh-daily-task-sections small{display:block;margin-top:5px;color:var(--dsw-alias-label-tertiary)}
.dsh-daily-task-empty{text-align:center;padding:52px 16px;color:var(--dsw-alias-label-secondary)}
.dsh-daily-error{border:1px solid var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);padding:12px;border-radius:8px;margin:12px 0;overflow-wrap:anywhere}
.dsh-daily-small{font-size:12px}
@media(max-width:600px){.dsh-daily-tasks-inner{padding:20px 14px}.dsh-daily-task-new{flex-wrap:wrap}.dsh-daily-task-new input{flex-basis:100%}}
`;

export function registerTaskPanel(ctx, React, capability) {
  const h = React.createElement;
  ctx.effect(() => ctx.locale.register(NS, COPY), 'daily-workspace: task copy');
  const t = ctx.locale.bind(NS);
  async function call(method, input) {
    const service = capability.getSnapshot().service;
    if (!service || typeof service[method] !== 'function') throw new Error(t('errorUnavailable'));
    const result = await service[method](input);
    if (!result.ok) throw new Error(result.error?.message || t('failed'));
    return result.value;
  }
  function Icon({ size = 18 }) {
    return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true },
      h('path', { d: 'M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10H3Z' }), h('path', { d: 'M12 11v6m-3-3h6' }));
  }
  function TasksPanel() {
    const capabilityState = React.useSyncExternalStore(capability.subscribe, capability.getSnapshot, capability.getSnapshot);
    const serviceReady = capabilityState.status === 'ready';
    const [tasks, setTasks] = React.useState([]);
    const [root, setRoot] = React.useState('');
    const [title, setTitle] = React.useState('');
    const [archived, setArchived] = React.useState(false);
    const [busy, setBusy] = React.useState('');
    const [loading, setLoading] = React.useState(true);
    const [error, setError] = React.useState('');
    const [editing, setEditing] = React.useState(null);
    const [editTitle, setEditTitle] = React.useState('');
    const [files, setFiles] = React.useState(null);
    const request = React.useRef(null);
    const pendingNavigation = React.useRef(0);
    const generation = React.useRef(0);
    const alive = React.useRef(true);
    async function refresh() {
      const mine = ++generation.current;
      setLoading(true);
      try {
        const data = await call('list', { archived: archived ? 'only' : 'exclude' });
        if (alive.current && mine === generation.current) { setTasks(data.tasks); setRoot(data.root); }
      } catch (failure) {
        if (alive.current && mine === generation.current) setError(failure.message);
      } finally {
        if (alive.current && mine === generation.current) setLoading(false);
      }
    }
    React.useEffect(() => {
      alive.current = true;
      if (serviceReady) void refresh();
      else setLoading(false);
      return () => { alive.current = false; generation.current++; pendingNavigation.current++; };
    }, [archived, serviceReady]);
    async function action(id, fn) {
      setBusy(id); setError('');
      try { await fn(); } catch (failure) { if (alive.current) setError(failure.message); }
      finally { if (alive.current) { setBusy(''); await refresh(); } }
    }
    async function create(event) {
      event.preventDefault();
      if (!title.trim() || busy || !serviceReady) return;
      if (!request.current) request.current = { requestId: globalThis.crypto.randomUUID(), title: title.trim() };
      const navigation = ++pendingNavigation.current;
      await action('create', async () => {
        const task = await call('create', request.current);
        request.current = null;
        if (!alive.current || navigation !== pendingNavigation.current) return;
        setTitle('');
        if (!task.archived) ctx.uiWorkspace.openSession(task.sessionId);
      });
    }
    async function openTask(task) {
      const navigation = ++pendingNavigation.current;
      await action(task.id, async () => {
        const opened = await call('open', { id: task.id });
        if (alive.current && navigation === pendingNavigation.current) ctx.uiWorkspace.openSession(opened.sessionId);
      });
    }
    const button = (label, onClick, extra = {}) => h('button', { type: 'button', className: 'dsh-daily-button', disabled: !!busy || !serviceReady, onClick, ...extra }, label);
    return h('section', { className: 'dsh-daily-tasks', 'aria-label': t('title') }, h('style', null, STYLE),
      h('div', { className: 'dsh-daily-tasks-inner' },
        h('h1', null, t('title')), h('p', null, t('description')),
        h('form', { className: 'dsh-daily-task-new', onSubmit: create },
          h('input', { className: 'dsh-daily-input', value: title, maxLength: 200, placeholder: t('titlePlaceholder'), 'aria-label': t('titlePlaceholder'), disabled: !!busy || !serviceReady, onChange: event => { setTitle(event.target.value); request.current = null; } }),
          h('button', { type: 'submit', className: 'dsh-daily-button dsh-daily-button-primary', disabled: !!busy || !title.trim() || !serviceReady }, t(busy === 'create' ? 'creating' : 'create'))),
        h('p', { className: 'dsh-daily-small' }, t('usage')),
        capabilityState.status === 'loading' || capabilityState.status === 'idle' ? h('p', { role: 'status' }, t('serviceLoading')) : null,
        capabilityState.status === 'error' ? h('div', { className: 'dsh-daily-error', role: 'alert' },
          h('p', null, t('serviceFailed')), h('p', { className: 'dsh-daily-small' }, capabilityState.message),
          h('button', { type: 'button', className: 'dsh-daily-button', disabled: !capabilityState.canRetry, onClick: () => { void capability.retry(); } }, t('retry'))) : null,
        error ? h('div', { className: 'dsh-daily-error', role: 'alert' }, error) : null,
        h('div', { className: 'dsh-daily-task-tabs' },
          button(t('current'), () => setArchived(false), { 'aria-pressed': !archived }),
          button(t('archived'), () => setArchived(true), { 'aria-pressed': archived }),
          button(t('refresh'), refresh, { className: 'dsh-daily-button dsh-daily-refresh' })),
        loading ? h('p', { role: 'status' }, t('loading')) : null,
        serviceReady && !loading && tasks.length === 0 ? h('div', { className: 'dsh-daily-task-empty' }, h('strong', null, t(archived ? 'emptyArchived' : 'empty')), !archived ? h('p', null, t('emptyDescription')) : null) : null,
        h('div', { className: 'dsh-daily-task-list' }, tasks.map(task => h('article', { className: 'dsh-daily-task-row', key: task.id },
          editing === task.id ? h('form', { className: 'dsh-daily-task-heading', onSubmit: event => { event.preventDefault(); void action(task.id, async () => { await call('rename', { id: task.id, title: editTitle.trim() }); if (alive.current) setEditing(null); }); } },
            h('input', { className: 'dsh-daily-input', value: editTitle, maxLength: 200, 'aria-label': t('rename'), onChange: event => setEditTitle(event.target.value), autoFocus: true }),
            h('button', { className: 'dsh-daily-button', type: 'submit', disabled: !!busy || !editTitle.trim() }, t('save')), button(t('cancel'), () => setEditing(null)))
          : h('div', { className: 'dsh-daily-task-heading' }, h('div', { className: 'dsh-daily-task-name' }, task.title),
            !task.archived ? button(t('open'), () => openTask(task), { className: 'dsh-daily-button dsh-daily-button-primary' }) : null),
          h('div', { className: 'dsh-daily-task-time' }, new Date(task.createdAt).toLocaleString()),
          h('div', { className: 'dsh-daily-task-actions' },
            button(t(files === task.id ? 'close' : 'files'), () => setFiles(files === task.id ? null : task.id)),
            button(t('rename'), () => { setEditing(task.id); setEditTitle(task.title); }),
            button(t(task.archived ? 'restore' : 'archive'), () => action(task.id, () => call('archive', { id: task.id, archived: !task.archived })))),
          files === task.id ? h('div', null,
            h('div', { className: 'dsh-daily-task-sections' }, ['inputs', 'work', 'outputs'].map(section => button(h(React.Fragment, null, t(section), h('small', null, section + '/')), () => action(task.id, () => call('openFolder', { id: task.id, section })), { key: section }))),
            h('p', { className: 'dsh-daily-small' }, t('folderHint')), button(t('root'), () => action(task.id, () => call('openFolder', { id: task.id, section: 'root' }))),
            h('div', { className: 'dsh-daily-task-path' }, task.path)) : null))),
        h('p', { className: 'dsh-daily-small' }, t('archiveHint')),
        root ? h('div', { className: 'dsh-daily-task-path' }, root) : null));
  }
  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL, order: 36, label: () => t('title') }, Icon)), 'daily-workspace: task navigation');
  ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL, locale: NS }, TasksPanel)), 'daily-workspace: task panel');
}
