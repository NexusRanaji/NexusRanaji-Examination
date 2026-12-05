import { PoolLike } from './pool.ts';
import {
  AttemptScopeActor,
  CommunicationRepo,
  DbContext,
  QuestionScopeActor,
  SchoolNoticeRecord,
  StudyMaterialRecord,
  SupportTicketRecord,
} from './repositories.ts';
import { PostgresSchoolNoticeRepository } from './school-notice.repository.ts';
import { PostgresStudyMaterialRepository } from './study-material.repository.ts';
import { PostgresSupportTicketRepository } from './support-ticket.repository.ts';

/**
 * Composite CommunicationRepo delegating to the dedicated
 * SchoolNotice, StudyMaterial, and SupportTicket repositories.
 */
export class PostgresCommunicationRepository implements CommunicationRepo {
  public readonly notices: PostgresSchoolNoticeRepository;
  public readonly studyMaterials: PostgresStudyMaterialRepository;
  public readonly supportTickets: PostgresSupportTicketRepository;

  constructor(pool: PoolLike) {
    this.notices = new PostgresSchoolNoticeRepository(pool);
    this.studyMaterials = new PostgresStudyMaterialRepository(pool);
    this.supportTickets = new PostgresSupportTicketRepository(pool);
  }

  public async listNotices(audience?: string, tx?: DbContext): Promise<Array<Record<string, unknown>>> {
    const res = await this.notices.listNotices(audience, tx);
    return res.items as unknown as Array<Record<string, unknown>>;
  }

  public async createNotice(notice: Record<string, unknown>, tx?: DbContext): Promise<Record<string, unknown>> {
    const created = await this.notices.createNotice(notice as unknown as SchoolNoticeRecord, tx);
    return created as unknown as Record<string, unknown>;
  }

  public async listStudyMaterials(
    filters: { classId?: string; subjectId?: string; divisionId?: string; teacherId?: string },
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<StudyMaterialRecord[]> {
    const res = await this.studyMaterials.listStudyMaterials(filters, tx, actor);
    return res.items;
  }

  public async createStudyMaterial(
    material: StudyMaterialRecord,
    tx?: DbContext,
    actor?: QuestionScopeActor
  ): Promise<StudyMaterialRecord> {
    return this.studyMaterials.createStudyMaterial(material, tx, actor);
  }

  public async deleteStudyMaterial(
    materialId: string,
    tx?: DbContext,
    actor?: QuestionScopeActor
  ): Promise<boolean> {
    return this.studyMaterials.deleteStudyMaterial(materialId, tx, actor);
  }

  public async listSupportTickets(
    filters: { parentId?: string; recipientId?: string; status?: SupportTicketRecord['status'] },
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<SupportTicketRecord[]> {
    const res = await this.supportTickets.listSupportTickets(filters, tx, actor);
    return res.items;
  }

  public async createSupportTicket(
    ticket: SupportTicketRecord,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<SupportTicketRecord> {
    return this.supportTickets.createSupportTicket(ticket, tx, actor);
  }

  public async addTicketReply(
    ticketId: string,
    reply: Record<string, unknown>,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<void> {
    return this.supportTickets.addTicketReply(ticketId, reply, tx, actor);
  }
}
