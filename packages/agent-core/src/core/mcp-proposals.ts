import * as fs from 'fs';
import * as path from 'path';
import type { McpEditProposal } from '@synapse/shared-protocol';

export class McpProposalStore {
  constructor(private readonly getProposalsDir: () => string) {}

  listAll(): McpEditProposal[] {
    const dir = this.getProposalsDir();
    if (!dir || !fs.existsSync(dir)) return [];
    const out: McpEditProposal[] = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      try {
        const item = JSON.parse(
          fs.readFileSync(path.join(dir, ent.name), 'utf-8')
        ) as McpEditProposal;
        if (item && item.id && item.targetPath) {
          out.push(item);
        }
      } catch {
        // skip corrupt proposal JSON
      }
    }
    return out.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  }

  listPending(): McpEditProposal[] {
    return this.listAll().filter((item) => item.status === 'pending');
  }

  getProposal(proposalId: string): McpEditProposal | null {
    const dir = this.getProposalsDir();
    if (!dir) return null;
    const fp = path.join(dir, `${proposalId.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`);
    if (!fs.existsSync(fp)) return null;
    try {
      return JSON.parse(fs.readFileSync(fp, 'utf-8')) as McpEditProposal;
    } catch {
      return null;
    }
  }

  createProposal(input: {
    id?: string;
    targetPath: string;
    proposedContent: string;
    reason: string;
    agentName?: string;
  }): McpEditProposal {
    const dir = this.getProposalsDir();
    fs.mkdirSync(dir, { recursive: true });
    const id =
      input.id ||
      `prop_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const proposal: McpEditProposal = {
      id,
      targetPath: input.targetPath,
      proposedContent: input.proposedContent,
      reason: input.reason || 'Proposed edit',
      agentName: input.agentName || 'Synapse Agent',
      createdAt: new Date().toISOString(),
      status: 'pending',
    };
    const fp = path.join(dir, `${id.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`);
    fs.writeFileSync(fp, JSON.stringify(proposal, null, 2), 'utf-8');
    return proposal;
  }

  markStatus(proposalId: string, status: 'applied' | 'dismissed'): McpEditProposal | null {
    const dir = this.getProposalsDir();
    if (!dir) return null;
    const fp = path.join(dir, `${proposalId.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`);
    if (!fs.existsSync(fp)) return null;
    try {
      const item = JSON.parse(fs.readFileSync(fp, 'utf-8')) as McpEditProposal;
      item.status = status;
      fs.writeFileSync(fp, JSON.stringify(item, null, 2), 'utf-8');
      return item;
    } catch {
      return null;
    }
  }
}
