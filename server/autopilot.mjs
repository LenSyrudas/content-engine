import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function registerAutopilot(app, { dataRoot, projectsRoot, readProject, createProject, canStart }) {
  const file = path.join(dataRoot, 'autopilot.json');
  const folder = path.join(dataRoot, 'Finished films');
  let run = null;
  try { run = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }

  // Serialize timer ticks and operator actions, including while copying a large master.
  let tail = Promise.resolve();
  function serial(action) {
    const result = tail.then(action);
    tail = result.catch(() => {});
    return result;
  }

  async function save(changes) {
    const next = { ...run, ...changes };
    await writeFile(`${file}.tmp`, JSON.stringify(next, null, 2));
    await rename(`${file}.tmp`, file);
    run = next;
  }

  function status() {
    if (!run) return null;
    const { template, ...info } = run;
    return { ...info, folder };
  }

  async function advance() {
    if (!run || run.ended || (run.paused && !run.current)) return;
    if (run.current) {
      const project = await readProject(run.current);
      if (!project) throw new Error('Current project unavailable. Check the workspace before resuming.');
      if (project.status === 'running') return;
      if (project.status !== 'completed') {
        throw new Error('Resume the stopped production in the library, then resume Autopilot.');
      }
      const title = (project.package?.title || 'Film').replace(/[^\p{L}\p{N} -]/gu, '').slice(0, 70);
      const output = path.join(folder, `${title} - ${project.id}.mp4`);
      await mkdir(folder, { recursive: true });
      const master = project.media?.smoothPlayback ? 'smooth-master.mp4' : 'master.mp4';
      await copyFile(path.join(projectsRoot, project.id, master), `${output}.part`);
      await rename(`${output}.part`, output);
      const completed = run.completed + 1;
      await save({
        completed, last: project.id, current: null, error: null,
        ended: run.stopping || completed === run.count,
        nextAt: Date.now() + run.minutes * 60000,
      });
    }
    if (run.ended || run.paused || Date.now() < run.nextAt || !canStart()) return;

    // Reserve the ID before submitting. After a restart the regular queue
    // recovers running projects; a missing reservation never triggers a duplicate.
    const id = randomUUID();
    await save({ current: id });
    await createProject(id, structuredClone(run.template));
  }

  async function tick() {
    if (run?.error) return;
    try { await advance(); }
    catch (error) { await save({ paused: true, error: error.message }); }
  }

  app.get('/api/autopilot', (_req, res) => res.json(status()));
  app.post('/api/autopilot/:action', async (req, res) => {
    await serial(async () => {
      if (!run || run.ended) return res.status(409).json({ error: 'No active run.' });
      switch (req.params.action) {
        case 'pause': await save({ paused: true }); break;
        case 'resume': await save({ paused: false, error: null, stopping: false }); break;
        case 'stop':
          await save({ stopping: true, paused: true, ended: !run.current || Boolean(run.error) });
          break;
        default: return res.sendStatus(404);
      }
      res.json(status());
    });
  });

  function schedule() {
    setTimeout(() => serial(tick).catch(console.error).finally(schedule), 1500).unref();
  }
  schedule();
  return {
    start: (template, { count, minutes }) => serial(async () => {
      if (run && !run.ended) throw new Error('Finish or stop the current Autopilot run first.');
      if (!template.spec.autonomous || !Number.isSafeInteger(count) || count < 0 || count > 1000 ||
          !Number.isSafeInteger(minutes) || minutes < 0 || minutes > 10080) {
        throw new Error('Autopilot requires autonomous direction, 0–1000 films and a 0–10080 minute break.');
      }
      await mkdir(folder, { recursive: true });
      const id = randomUUID();
      await save({ template, count, minutes, completed: 0, paused: false, stopping: false,
        ended: false, current: id, last: null, nextAt: null, error: null });
      try { return await createProject(id, structuredClone(template)); }
      catch (error) {
        await save({ ended: true, error: error.message });
        throw error;
      }
    }),
  };
}
