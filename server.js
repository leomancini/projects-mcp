import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const PROJECTS_API = 'https://leomancini.net/site/controllers/getProjectsList.php';
const PROJECTS_BASE = 'https://leomancini.net/projects';
const CACHE_TTL_MS = 5 * 60 * 1000;

let cachedAll = null;
let cachedAllAt = 0;

async function fetchProjects(searchQuery) {
  const url = new URL(PROJECTS_API);
  if (searchQuery) url.searchParams.set('search', searchQuery);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Upstream returned ${res.status}`);
  return res.json();
}

async function fetchAllProjectsCached() {
  const now = Date.now();
  if (cachedAll && now - cachedAllAt < CACHE_TTL_MS) return cachedAll;
  cachedAll = await fetchProjects('');
  cachedAllAt = now;
  return cachedAll;
}

function toArray(maybeArrayOrObject) {
  if (!maybeArrayOrObject) return [];
  if (Array.isArray(maybeArrayOrObject)) return maybeArrayOrObject;
  if (typeof maybeArrayOrObject === 'object') return Object.values(maybeArrayOrObject);
  return [];
}

function projectsAsArray(payload) {
  return toArray(payload?.projects);
}

async function fetchLongDescription(id) {
  const res = await fetch(`${PROJECTS_BASE}/${encodeURIComponent(id)}/longDescription.txt`);
  if (!res.ok) return null;
  return (await res.text()).trim() || null;
}

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);
const EXT_TO_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp'
};

const VIDEO_EXTENSIONS = new Set(['mp4', 'mov', 'webm']);

// Public, directly fetchable URLs for every screenshot/video in a project.
function getProjectMedia(id, project) {
  const media = [];
  for (const filename of toArray(project?.files?.screenshots)) {
    if (typeof filename !== 'string') continue;
    const ext = filename.split('.').pop()?.toLowerCase();
    const type = IMAGE_EXTENSIONS.has(ext) ? 'image' : VIDEO_EXTENSIONS.has(ext) ? 'video' : null;
    if (!type) continue;
    media.push({
      filename,
      type,
      url: `${PROJECTS_BASE}/${encodeURIComponent(id)}/screenshots/${encodeURIComponent(filename)}`
    });
  }
  return media;
}

function getProjectImageUrls(id, project) {
  const screenshots = toArray(project?.files?.screenshots);
  const urls = [];
  for (const filename of screenshots) {
    if (typeof filename !== 'string') continue;
    const ext = filename.split('.').pop()?.toLowerCase();
    if (ext && IMAGE_EXTENSIONS.has(ext)) {
      urls.push({
        url: `${PROJECTS_BASE}/${encodeURIComponent(id)}/screenshots/${encodeURIComponent(filename)}`,
        mimeType: EXT_TO_MIME[ext]
      });
    }
  }
  return urls;
}

async function fetchImageAsContent({ url, mimeType }) {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return {
      type: 'image',
      data: buf.toString('base64'),
      mimeType: res.headers.get('content-type') || mimeType
    };
  } catch {
    return null;
  }
}

function buildServer() {
  const server = new McpServer({
    name: 'projects-mcp',
    version: '1.0.0'
  });

  server.registerTool(
    'search_projects',
    {
      title: 'Search projects',
      description:
        "Search Leo Mancini's projects by free-text terms, tags, and/or year ranges. Query syntax (space-separated): plain words match name/description/credits/links; #tag filters by tag (all-required); 2024 or 2020-2024 filters by year. Empty query returns every project. Returns full project metadata (manifest, files, tags, links).",
      inputSchema: {
        query: z
          .string()
          .default('')
          .describe(
            'Search query (e.g. "ai #github 2024-2025"). Empty string returns all projects.'
          )
      }
    },
    async ({ query }) => {
      const data = await fetchProjects(query ?? '');
      return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }]
      };
    }
  );

  server.registerTool(
    'get_project',
    {
      title: 'Get project',
      description:
        'Get full info for one project by its directory id (e.g. "ai-phone"). Returns the project manifest, files, tags, links, the full longDescription (markdown-ish prose, null if the project has none), and a media[] list with the public, full-resolution URL of every screenshot and video (use these URLs when you need the actual file, e.g. to download or post it). Every screenshot is also attached as a base64 image content block, in media[] order, for previewing only. Use search_projects or list_tags first if you need to discover ids.',
      inputSchema: {
        id: z.string().describe('Project directory id (e.g. "ai-phone")')
      }
    },
    async ({ id }) => {
      const data = await fetchAllProjectsCached();
      const project = projectsAsArray(data).find((p) => p?.directory?.id === id);
      if (!project) {
        return {
          content: [
            {
              type: 'text',
              text: `No project found with id "${id}". Try search_projects to discover valid ids.`
            }
          ],
          isError: true
        };
      }
      const longDescription = await fetchLongDescription(id);
      const enriched = { ...project, longDescription, media: getProjectMedia(id, project) };
      const content = [{ type: 'text', text: JSON.stringify(enriched, null, 2) }];
      const images = await Promise.all(
        getProjectImageUrls(id, project).map(fetchImageAsContent)
      );
      for (const img of images) {
        if (img) content.push(img);
      }
      return { content };
    }
  );

  server.registerTool(
    'list_tags',
    {
      title: 'List all tags',
      description:
        'List every unique tag across all projects with a count of how many projects use each tag, sorted by frequency. Use the tag values with #tag in search_projects.',
      inputSchema: {}
    },
    async () => {
      const data = await fetchAllProjectsCached();
      const counts = new Map();
      for (const project of projectsAsArray(data)) {
        for (const tag of toArray(project?.manifest?.tags)) {
          counts.set(tag, (counts.get(tag) ?? 0) + 1);
        }
      }
      const sorted = [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([tag, count]) => ({ tag, count }));
      return {
        content: [{ type: 'text', text: JSON.stringify(sorted, null, 2) }]
      };
    }
  );

  return server;
}

const app = express();
app.use(express.json({ limit: '4mb' }));

async function handleMcp(req, res) {
  try {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined
    });
    res.on('close', () => {
      transport.close();
    });
    const server = buildServer();
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('MCP request error:', err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal error' },
        id: null
      });
    }
  }
}

app.post('/mcp', handleMcp);
app.get('/mcp', handleMcp);
app.delete('/mcp', handleMcp);

app.get('/', (_req, res) => {
  res.json({
    name: 'Projects MCP',
    description: "MCP server exposing Leo Mancini's projects portfolio.",
    endpoint: '/mcp',
    transport: 'streamable-http',
    tools: ['search_projects', 'get_project', 'list_tags'],
    upstream: PROJECTS_API
  });
});

const port = 3131;
app.listen(port, () => {
  console.log(`Projects MCP server running at http://localhost:${port}`);
});
