import { KaneoError, type Column, type KaneoClient } from './kaneo';
import { COLUMN_HEADER, PROJECT_HEADER, type MailAttachment, type TaskMail } from './message';

export const DEFAULT_COLUMN = 'mail';

/** Kaneo caps a task at 100 attachments. */
const MAX_ATTACHMENTS = 100;

export type Outcome =
  { state: 'accepted'; taskId: string } | { state: 'rejected'; reason: string } | { state: 'retry'; reason: string };

/**
 * Picks the target column. An explicit header value matches a column id, slug or
 * name. Without one, the column called "mail" wins, else the first column on the board.
 */
export function resolveColumn(columns: Column[], wanted: string | null): Column | undefined {
  if (wanted !== null) {
    const needle = wanted.toLowerCase();
    return (
      columns.find((c) => c.id === wanted) ??
      columns.find((c) => c.slug === needle) ??
      columns.find((c) => c.name.toLowerCase() === needle)
    );
  }

  const sorted = [...columns].sort((a, b) => a.position - b.position);
  return sorted.find((c) => c.slug === DEFAULT_COLUMN || c.name.toLowerCase() === DEFAULT_COLUMN) ?? sorted[0];
}

export class Processor {
  private readonly columns = new Map<string, Promise<Column[]>>();

  constructor(private readonly kaneo: KaneoClient) {}

  async process(mail: TaskMail): Promise<Outcome> {
    if (!mail.projectId) {
      return { state: 'rejected', reason: `missing ${PROJECT_HEADER} header` };
    }

    try {
      const columns = await this.columnsOf(mail.projectId);
      const column = resolveColumn(columns, mail.column);
      if (!column) {
        const reason =
          mail.column === null
            ? `project ${mail.projectId} has no columns`
            : `no column matching ${COLUMN_HEADER} "${mail.column}" in project ${mail.projectId}`;
        return { state: 'rejected', reason };
      }

      const { description, draftAssetIds } = await this.attach(mail.projectId, mail.description, mail.attachments);
      const task = await this.kaneo.createTask(mail.projectId, {
        title: mail.title,
        description,
        status: column.slug,
        ...(mail.dueDate ? { dueDate: mail.dueDate } : {}),
        ...(draftAssetIds.length > 0 ? { draftAssetIds } : {}),
      });
      return { state: 'accepted', taskId: task.id };
    } catch (error) {
      if (error instanceof KaneoError) {
        return { state: error.permanent ? 'rejected' : 'retry', reason: error.message };
      }
      throw error;
    }
  }

  /** Columns are fetched once per project per run. */
  private columnsOf(projectId: string): Promise<Column[]> {
    let columns = this.columns.get(projectId);
    if (!columns) {
      columns = this.kaneo.getColumns(projectId);
      this.columns.set(projectId, columns);
    }
    return columns;
  }

  /**
   * Uploads the mail's attachments and appends them to the description as
   * `kaneo-attachment` tags, the same markup the Kaneo editor writes. Kaneo
   * only binds assets that the description references, so the tag (which
   * carries the asset URL) is not optional.
   *
   * A Kaneo 400 (file too large or empty) drops that one attachment and notes
   * it, so oversize mail still produces a task. Any other KaneoError is a
   * message-level problem and propagates to the normal accept/reject/retry logic.
   */
  private async attach(
    projectId: string,
    description: string,
    attachments: MailAttachment[],
  ): Promise<{ description: string; draftAssetIds: string[] }> {
    const lines: string[] = description === '' ? [] : [description];
    const draftAssetIds: string[] = [];

    for (const attachment of attachments.slice(0, MAX_ATTACHMENTS)) {
      try {
        const staged = await this.kaneo.stageAssetUpload(projectId, attachment);
        await this.kaneo.uploadAssetBytes(staged, attachment.content);
        const asset = await this.kaneo.finalizeAssetUpload(projectId, attachment, staged.key);
        draftAssetIds.push(asset.id);
        lines.push(attachmentTag(asset.url, attachment));
      } catch (error) {
        if (!(error instanceof KaneoError) || error.status !== 400) throw error;
        lines.push(`> ${attachment.filename} could not be attached: ${error.message}`);
      }
    }

    if (attachments.length > MAX_ATTACHMENTS) {
      lines.push(
        `> ${attachments.length - MAX_ATTACHMENTS} of ${attachments.length} attachments were not attached (limit ${MAX_ATTACHMENTS}).`,
      );
    }

    return { description: lines.join('\n\n'), draftAssetIds };
  }
}

/** Minimal HTML escaping, since the tag embeds the filename in an attribute. */
function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function attachmentTag(url: string, attachment: MailAttachment): string {
  return (
    `<kaneo-attachment url="${escapeHtml(url)}" filename="${escapeHtml(attachment.filename)}"` +
    ` mime-type="${escapeHtml(attachment.contentType)}" size="${attachment.size}" />`
  );
}
