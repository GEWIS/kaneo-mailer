import { describe, expect, it, vi } from 'vitest';
import {
  KaneoError,
  type Asset,
  type AttachmentUpload,
  type Column,
  type CreateTaskInput,
  type KaneoClient,
  type StagedUpload,
  type Task,
} from '../src/kaneo';
import type { MailAttachment, TaskMail } from '../src/message';
import { Processor, resolveColumn } from '../src/processor';

const column = (slug: string, position: number, name = slug): Column => ({
  id: `id-${slug}`,
  projectId: 'p1',
  name,
  slug,
  position,
});

const columns = [column('done', 2, 'Done'), column('to-do', 0, 'To Do'), column('mail', 1, 'Mail')];

const mail = (overrides: Partial<TaskMail> = {}): TaskMail => ({
  projectId: 'p1',
  column: null,
  title: 'Title',
  description: 'Body',
  dueDate: null,
  attachments: [],
  ...overrides,
});

const attachment = (
  filename = 'report.pdf',
  contentType = 'application/pdf',
  content = Buffer.from('pdf'),
): MailAttachment => ({ filename, contentType, size: content.byteLength, content });

function fakeKaneo(cols: Column[] | KaneoError = columns, create: KaneoError | null = null) {
  const getColumns = vi.fn<(projectId: string) => Promise<Column[]>>(() =>
    cols instanceof KaneoError ? Promise.reject(cols) : Promise.resolve(cols),
  );
  const createTask = vi.fn<(projectId: string, input: CreateTaskInput) => Promise<Task>>(() =>
    create
      ? Promise.reject(create)
      : Promise.resolve({ id: 't1', projectId: 'p1', number: 1, title: 'Title', status: 'mail' }),
  );
  const stageAssetUpload = vi.fn<(projectId: string, upload: AttachmentUpload) => Promise<StagedUpload>>(() =>
    Promise.resolve({ key: 'k1', uploadUrl: 'https://s3.example.com/put', headers: {} }),
  );
  const uploadAssetBytes = vi.fn<(staged: StagedUpload, content: Buffer) => Promise<void>>(() => Promise.resolve());
  const finalizeAssetUpload = vi.fn<(projectId: string, upload: AttachmentUpload, key: string) => Promise<Asset>>(() =>
    Promise.resolve({ id: 'a1', url: 'https://kaneo.example.com/api/asset/a1' }),
  );
  return {
    getColumns,
    createTask,
    stageAssetUpload,
    uploadAssetBytes,
    finalizeAssetUpload,
    kaneo: {
      getColumns,
      createTask,
      stageAssetUpload,
      uploadAssetBytes,
      finalizeAssetUpload,
    } as unknown as KaneoClient,
  };
}

describe('resolveColumn', () => {
  it('prefers the mail column by default', () => {
    expect(resolveColumn(columns, null)?.slug).toBe('mail');
  });

  it('falls back to the first column by position', () => {
    expect(resolveColumn([column('done', 2), column('backlog', 0)], null)?.slug).toBe('backlog');
  });

  it('matches a column named Mail with another slug', () => {
    expect(resolveColumn([column('to-do', 0), column('inbox', 1, 'Mail')], null)?.slug).toBe('inbox');
  });

  it('matches an explicit id, slug or name', () => {
    expect(resolveColumn(columns, 'id-done')?.slug).toBe('done');
    expect(resolveColumn(columns, 'To-Do')?.slug).toBe('to-do');
    expect(resolveColumn(columns, 'to do')?.slug).toBe('to-do');
  });

  it('returns undefined for an unknown explicit column', () => {
    expect(resolveColumn(columns, 'nope')).toBeUndefined();
  });

  it('returns undefined for a project without columns', () => {
    expect(resolveColumn([], null)).toBeUndefined();
  });
});

describe('Processor', () => {
  it('creates a task in the resolved column', async () => {
    const { kaneo, createTask } = fakeKaneo();
    const outcome = await new Processor(kaneo).process(mail({ dueDate: '2026-12-24T17:30:00.000Z' }));

    expect(outcome).toEqual({ state: 'accepted', taskId: 't1' });
    expect(createTask).toHaveBeenCalledWith('p1', {
      title: 'Title',
      description: 'Body',
      status: 'mail',
      dueDate: '2026-12-24T17:30:00.000Z',
    });
  });

  it('rejects mail without a project header', async () => {
    const { kaneo, getColumns } = fakeKaneo();
    const outcome = await new Processor(kaneo).process(mail({ projectId: null }));
    expect(outcome.state).toBe('rejected');
    expect(outcome).toHaveProperty('reason', 'missing x-kaneo-project-id header');
    expect(getColumns).not.toHaveBeenCalled();
  });

  it('rejects an unknown column', async () => {
    const { kaneo } = fakeKaneo();
    const outcome = await new Processor(kaneo).process(mail({ column: 'nope' }));
    expect(outcome).toEqual({
      state: 'rejected',
      reason: 'no column matching x-kaneo-column "nope" in project p1',
    });
  });

  it('rejects a project without columns', async () => {
    const { kaneo } = fakeKaneo([]);
    expect(await new Processor(kaneo).process(mail())).toMatchObject({ state: 'rejected' });
  });

  it('rejects when Kaneo refuses the project', async () => {
    const { kaneo } = fakeKaneo(new KaneoError('forbidden', 403));
    expect(await new Processor(kaneo).process(mail())).toEqual({ state: 'rejected', reason: 'forbidden' });
  });

  it('retries on temporary errors', async () => {
    const { kaneo } = fakeKaneo(columns, new KaneoError('server down', 503));
    expect(await new Processor(kaneo).process(mail())).toEqual({ state: 'retry', reason: 'server down' });
  });

  it('rethrows unexpected errors', async () => {
    const { kaneo, getColumns } = fakeKaneo();
    getColumns.mockRejectedValueOnce(new TypeError('boom'));
    await expect(new Processor(kaneo).process(mail())).rejects.toThrow('boom');
  });

  it('fetches columns once per project', async () => {
    const { kaneo, getColumns } = fakeKaneo();
    const processor = new Processor(kaneo);
    await processor.process(mail());
    await processor.process(mail());
    await processor.process(mail({ projectId: 'p2' }));
    expect(getColumns).toHaveBeenCalledTimes(2);
  });

  it('uploads attachments and references them in the description', async () => {
    const { kaneo, stageAssetUpload, uploadAssetBytes, finalizeAssetUpload, createTask } = fakeKaneo();
    const outcome = await new Processor(kaneo).process(
      mail({ attachments: [attachment(), attachment('photo.png', 'image/png')] }),
    );

    expect(outcome).toEqual({ state: 'accepted', taskId: 't1' });
    expect(stageAssetUpload).toHaveBeenCalledTimes(2);
    expect(stageAssetUpload).toHaveBeenCalledWith('p1', attachment());
    expect(uploadAssetBytes).toHaveBeenCalledWith(
      { key: 'k1', uploadUrl: 'https://s3.example.com/put', headers: {} },
      attachment().content,
    );
    expect(finalizeAssetUpload).toHaveBeenCalledWith('p1', attachment(), 'k1');
    expect(createTask).toHaveBeenCalledWith('p1', {
      title: 'Title',
      description:
        'Body\n\n<kaneo-attachment url="https://kaneo.example.com/api/asset/a1" filename="report.pdf" mime-type="application/pdf" size="3" />' +
        '\n\n<kaneo-attachment url="https://kaneo.example.com/api/asset/a1" filename="photo.png" mime-type="image/png" size="3" />',
      status: 'mail',
      draftAssetIds: ['a1', 'a1'],
    });
  });

  it('escapes the filename in the attachment tag', async () => {
    const { kaneo, createTask } = fakeKaneo();
    await new Processor(kaneo).process(mail({ description: '', attachments: [attachment('a&b"<>quote.pdf')] }));
    expect(createTask).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({
        description:
          '<kaneo-attachment url="https://kaneo.example.com/api/asset/a1" filename="a&amp;b&quot;&lt;&gt;quote.pdf" mime-type="application/pdf" size="3" />',
      }),
    );
  });

  it('keeps the task and notes an attachment Kaneo rejects as too large', async () => {
    const { kaneo, stageAssetUpload, createTask } = fakeKaneo();
    stageAssetUpload.mockRejectedValueOnce(
      new KaneoError('POST /draft-upload/p1 returned 400: Upload exceeds the maximum upload size of 10MB.', 400),
    );

    const outcome = await new Processor(kaneo).process(mail({ attachments: [attachment()] }));

    expect(outcome).toEqual({ state: 'accepted', taskId: 't1' });
    const body = createTask.mock.calls[0]![1];
    expect(body.description).toBe(
      'Body\n\n> report.pdf could not be attached: POST /draft-upload/p1 returned 400: Upload exceeds the maximum upload size of 10MB.',
    );
    expect(body).not.toHaveProperty('draftAssetIds');
  });

  it('rejects the mail when uploading an attachment is forbidden', async () => {
    const { kaneo, stageAssetUpload } = fakeKaneo();
    stageAssetUpload.mockRejectedValueOnce(new KaneoError('forbidden', 403));
    const outcome = await new Processor(kaneo).process(mail({ attachments: [attachment()] }));
    expect(outcome).toEqual({ state: 'rejected', reason: 'forbidden' });
  });

  it('retries when the asset upload fails temporarily', async () => {
    const { kaneo, uploadAssetBytes } = fakeKaneo();
    uploadAssetBytes.mockRejectedValueOnce(new KaneoError('asset upload failed: ECONNRESET', 0));
    const outcome = await new Processor(kaneo).process(mail({ attachments: [attachment()] }));
    expect(outcome).toEqual({ state: 'retry', reason: 'asset upload failed: ECONNRESET' });
  });
});
