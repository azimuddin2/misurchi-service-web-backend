import { Types } from 'mongoose';
import { TTeamMember } from '../teamMember/teamMember.interface';

export type TStatus =
  | 'To-Do'
  | 'In Progress'
  | 'Needs Review'
  | 'Blocked/Dependencies'
  | 'Done'
  | 'Obsolete';

export type TNote = {
  text: string;
  status: TStatus;
  // Empty when the business owner writes the note (the owner is not a team member)
  author?: Types.ObjectId | TTeamMember;
  authorUser?: Types.ObjectId;
  authorName?: string;
  createdAt: Date;
};

export type TTaskHistoryAction =
  'created' | 'updated' | 'reassigned' | 'status_changed' | 'commented';

// One entry per thing that happened to a task, oldest first
export type TTaskHistory = {
  action: TTaskHistoryAction;
  actorUser?: Types.ObjectId | string;
  actorMember?: Types.ObjectId | TTeamMember;
  actorName?: string;
  // reassigned / created
  fromMember?: Types.ObjectId | TTeamMember | string;
  toMember?: Types.ObjectId | TTeamMember | string;
  reason?: string;
  // status_changed
  fromStatus?: TStatus;
  toStatus?: TStatus;
  // commented, or the note sent with a status change
  text?: string;
  // updated
  changes?: { field: string; from?: unknown; to?: unknown }[];
  createdAt: Date;
};

export type TBlockedInfo = {
  reason: string;
  resolver: Types.ObjectId | TTeamMember;
  taggedAt: Date;
  resolvedAt?: Date;
};

export type TTask = {
  vendor: Types.ObjectId;
  _id?: string;
  title: string;
  description: string;
  date: string;
  time: string;
  // The account that created the task. Only the initiator can edit it or mark it Done.
  initiatorUser?: Types.ObjectId | string;
  assignor: Types.ObjectId | TTeamMember;
  assignTeamMember: Types.ObjectId | TTeamMember;
  reviewers?: (Types.ObjectId | TTeamMember)[];
  blockedInfo?: TBlockedInfo;
  status: TStatus;
  notes?: TNote[];
  history?: TTaskHistory[];
  isDeleted: boolean;
};
