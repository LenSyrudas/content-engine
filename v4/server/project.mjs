import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { validateFilmSpec } from './story.mjs';

const PROJECT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function slugifyTitle(title) {
  const slug = String(title || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug || 'film';
}

async function writeJsonAtomic(file, value) {
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(temporary, file);
}

/**
 * Production projects live under <dataRoot>/v4/projects/<id>/:
 *   project.json, shots/<shotId>/..., renders/, audio/, delivery/.
 */
export function createProjectStore({ dataRoot }) {
  if (!dataRoot) throw new Error('createProjectStore requires dataRoot.');
  const root = path.join(dataRoot, 'v4', 'projects');

  const projectId = (id) => {
    if (typeof id !== 'string' || !PROJECT_ID.test(id)) throw new Error(`Invalid project id: ${JSON.stringify(id)}.`);
    return id;
  };

  function paths(id) {
    const dir = path.join(root, projectId(id));
    return {
      root: dir,
      spec: path.join(dir, 'project.json'),
      shotsDir: path.join(dir, 'shots'),
      rendersDir: path.join(dir, 'renders'),
      audioDir: path.join(dir, 'audio'),
      deliveryDir: path.join(dir, 'delivery'),
    };
  }

  async function createProject(spec, { id = null, createdAt = new Date().toISOString() } = {}) {
    const film = validateFilmSpec(spec);
    const chosenId = id === null || id === undefined
      ? projectId(`${slugifyTitle(film.title)}-${randomUUID().slice(0, 8)}`)
      : projectId(String(id));
    const projectPaths = paths(chosenId);
    if (existsSync(projectPaths.spec)) throw new Error(`Project ${chosenId} already exists.`);
    await Promise.all([projectPaths.shotsDir, projectPaths.rendersDir, projectPaths.audioDir, projectPaths.deliveryDir].map((dir) => mkdir(dir, { recursive: true })));
    const project = {
      schema: 'content-engine/v4-project',
      id: chosenId,
      createdAt,
      updatedAt: createdAt,
      status: 'planned',
      spec: film,
      shots: {},
      music: null,
      narration: null,
      mix: null,
      delivery: null,
    };
    await writeJsonAtomic(projectPaths.spec, project);
    return project;
  }

  async function getProject(id) {
    const file = paths(id).spec;
    let project;
    try {
      project = JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error(`Project ${id} was not found.`);
      throw new Error(`Project ${id} could not be read: ${error.message}`);
    }
    if (project?.schema !== 'content-engine/v4-project') throw new Error(`Project ${id} is not a v4 project file.`);
    return project;
  }

  async function saveProject(id, project, { updatedAt = new Date().toISOString() } = {}) {
    paths(id);
    await writeJsonAtomic(paths(id).spec, { ...project, id, updatedAt });
    return { ...project, id, updatedAt };
  }

  async function listProjects() {
    if (!existsSync(root)) return [];
    const entries = await readdir(root, { withFileTypes: true });
    const projects = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !PROJECT_ID.test(entry.name)) continue;
      try {
        projects.push(await getProject(entry.name));
      } catch { /* skip folders that are not v4 projects */ }
    }
    return projects.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  async function removeProject(id) {
    await rm(paths(id).root, { recursive: true, force: true });
  }

  return { root, paths, createProject, getProject, saveProject, listProjects, removeProject };
}
