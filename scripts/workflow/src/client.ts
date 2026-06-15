// Minimal Multica API client for Node.js scripts.
// Uses native fetch (Node 18+). No browser dependencies.

export interface Agent {
  id: string;
  name: string;
  description: string;
  instructions: string;
  model: string;
  runtime_id: string;
  status: string;
}

export interface CreateAgentRequest {
  name: string;
  description: string;
  instructions: string;
  runtime_id: string;
  model: string;
  visibility: "private" | "workspace";
  max_concurrent_tasks?: number;
}

export interface Issue {
  id: string;
  identifier: string;
  title: string;
  description: string;
  status: string;
  assignee_id: string | null;
  assignee_type: string | null;
}

export interface CreateIssueRequest {
  title: string;
  description: string;
  status?: string;
  assignee_type?: string;
  assignee_id?: string;
}

export interface UpdateIssueRequest {
  title?: string;
  description?: string;
  status?: string;
  assignee_type?: string;
  assignee_id?: string;
}

export interface AgentTaskResult {
  output: string;
  pr_url: string;
  session_id: string;
  work_dir: string;
}

export interface AgentTask {
  id: string;
  issue_id: string;
  agent_id: string;
  status: "queued" | "dispatched" | "running" | "completed" | "failed" | "cancelled";
  result: AgentTaskResult | null;
  error: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface IssueComment {
  id: string;
  issue_id: string;
  author_type: string;
  author_id: string;
  content: string;
  type: string;
  created_at: string;
  updated_at: string;
}

export interface Skill {
  id: string;
  name: string;
  description: string;
}

export interface CreateSkillRequest {
  name: string;
  description: string;
  content: string;
}

export class MulticaClient {
  private headers: Record<string, string>;

  constructor(baseUrl: string, token: string, workspaceId: string) {
    this.headers = {
      Authorization: `Bearer ${token}`,
      "X-Workspace-ID": workspaceId,
      "Content-Type": "application/json",
    };
    this.baseUrl = baseUrl;
  }

  private baseUrl: string;

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: { ...this.headers, ...(init?.headers ?? {}) },
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`API ${res.status} ${res.statusText} — ${path}\n${body}`);
    }

    // 204 No Content
    if (res.status === 204) return undefined as T;
    return res.json() as Promise<T>;
  }

  // --- Agents ---

  createAgent(data: CreateAgentRequest): Promise<Agent> {
    return this.request("/api/agents", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  listAgents(): Promise<Agent[]> {
    return this.request("/api/agents");
  }

  updateAgent(id: string, data: Partial<CreateAgentRequest>): Promise<Agent> {
    return this.request(`/api/agents/${id}`, {
      method: "PUT",
      body: JSON.stringify(data),
    });
  }

  setAgentSkills(agentId: string, skillIds: string[]): Promise<void> {
    return this.request(`/api/agents/${agentId}/skills`, {
      method: "PUT",
      body: JSON.stringify({ skill_ids: skillIds }),
    });
  }

  // --- Skills ---

  createSkill(data: CreateSkillRequest): Promise<Skill> {
    return this.request("/api/skills", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  listSkills(): Promise<Skill[]> {
    return this.request("/api/skills");
  }

  // --- Issues ---

  createIssue(data: CreateIssueRequest): Promise<Issue> {
    return this.request("/api/issues", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  updateIssue(id: string, data: UpdateIssueRequest): Promise<Issue> {
    return this.request(`/api/issues/${id}`, {
      method: "PUT",
      body: JSON.stringify(data),
    });
  }

  listComments(issueId: string, since?: string): Promise<IssueComment[]> {
    const query = since ? `?since=${encodeURIComponent(since)}` : "";
    return this.request(`/api/issues/${issueId}/comments${query}`);
  }

  // --- Tasks ---

  listTasksByIssue(issueId: string): Promise<AgentTask[]> {
    return this.request(`/api/issues/${issueId}/task-runs`);
  }
}
