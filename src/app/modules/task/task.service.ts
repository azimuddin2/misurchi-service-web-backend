import mongoose, { HydratedDocument, Types } from 'mongoose';
import { JwtPayload } from 'jsonwebtoken';
import QueryBuilder from '../../builder/QueryBuilder';
import AppError from '../../errors/AppError';
import { taskSearchableFields } from './task.constant';
import { TTask } from './task.interface';
import { Task } from './task.model';
import { TeamMember } from '../teamMember/teamMember.model';
import { TTeamMember } from '../teamMember/teamMember.interface';
import { NotificationServices } from '../notification/notification.service';
import { ModeType } from '../notification/notification.interface';
import { sendEmail } from '../../utils/sendEmail';
import {
  taskAssignedTemplate,
  taskBlockedTemplate,
  taskReviewTemplate,
} from './task.emailTemplate';
import { Vendor } from '../vendor/vendor.model';

// ─── Who is acting, and what they may do ─────────────────────────────

type TTaskActor = {
  userId: string;
  role: string;
  vendorId?: string;
  member: (TTeamMember & { _id: Types.ObjectId }) | null;
  name: string;
};

// A task in one of these statuses is closed. Closing and reopening belong to the initiator.
const CLOSED_TASK_STATUSES = ['Done', 'Obsolete'];

const isTaskClosed = (task: TTask) =>
  CLOSED_TASK_STATUSES.includes(task.status);

const MEMBER_SELECT = 'firstName lastName email role image';

const TASK_POPULATE = [
  { path: 'assignor', select: MEMBER_SELECT },
  { path: 'assignTeamMember', select: MEMBER_SELECT },
  { path: 'reviewers', select: MEMBER_SELECT },
  { path: 'blockedInfo.resolver', select: MEMBER_SELECT },
  { path: 'notes.author', select: MEMBER_SELECT },
  { path: 'history.actorMember', select: MEMBER_SELECT },
  { path: 'history.fromMember', select: MEMBER_SELECT },
  { path: 'history.toMember', select: MEMBER_SELECT },
];

// Works for a raw ObjectId and for a populated document alike
const idOf = (value: unknown): string | undefined => {
  if (!value) return undefined;
  const id = (value as { _id?: unknown })._id ?? value;
  return String(id);
};

const memberName = (member: { firstName?: string; lastName?: string }) =>
  `${member.firstName ?? ''} ${member.lastName ?? ''}`.trim();

// The logged-in account as a task participant. The business owner has no
// TeamMember record, so `member` is null for them.
const resolveTaskActor = async (user: JwtPayload): Promise<TTaskActor> => {
  const member = await TeamMember.findOne({
    user: user.userId,
    isDeleted: false,
  }).lean();

  return {
    userId: String(user.userId),
    role: user.role,
    vendorId: user.vendorId ? String(user.vendorId) : undefined,
    member: member as TTaskActor['member'],
    name: (member && memberName(member)) || user.name || 'Business owner',
  };
};

const assertTaskBelongsToActorVendor = (task: TTask, actor: TTaskActor) => {
  if (!actor.vendorId || idOf(task.vendor) !== actor.vendorId) {
    throw new AppError(403, 'You do not have access to this task');
  }
};

// The initiator is whoever created the task. Tasks created before
// `initiatorUser` existed fall back to `assignor`, and to the business owner
// when there is no assignor.
const isTaskInitiator = (task: TTask, actor: TTaskActor) => {
  if (task.initiatorUser) return idOf(task.initiatorUser) === actor.userId;
  if (task.assignor) {
    return !!actor.member && idOf(task.assignor) === String(actor.member._id);
  }
  return actor.role === 'vendor';
};

// The business owner steps in as initiator when the original initiator has
// left the team, so a task can never get stuck without one.
const canActAsInitiator = async (task: TTask, actor: TTaskActor) => {
  if (isTaskInitiator(task, actor)) return true;
  if (actor.role !== 'vendor' || !task.assignor) return false;

  const initiatorMember = await TeamMember.findById(idOf(task.assignor))
    .select('isDeleted isActive')
    .lean();

  return (
    !initiatorMember || initiatorMember.isDeleted || !initiatorMember.isActive
  );
};

const getTaskRoles = (task: TTask, actor: TTaskActor) => {
  const memberId = actor.member ? String(actor.member._id) : undefined;

  return {
    isOwner: actor.role === 'vendor',
    isAssignee: !!memberId && idOf(task.assignTeamMember) === memberId,
    isReviewer:
      !!memberId && (task.reviewers ?? []).some((r) => idOf(r) === memberId),
    isResolver: !!memberId && idOf(task.blockedInfo?.resolver) === memberId,
  };
};

// What the logged-in account may do with a task — sent with every task so the
// UI can show the right actions without re-implementing these rules.
const buildTaskPermissions = (
  task: TTask,
  actor: TTaskActor,
  initiator: boolean,
) => {
  const { isOwner, isAssignee, isReviewer, isResolver } = getTaskRoles(
    task,
    actor,
  );
  const isCompleted = isTaskClosed(task);

  return {
    isInitiator: initiator,
    isAssignee,
    canEdit: initiator,
    canComplete: initiator,
    canDelete: initiator || isOwner,
    canUpdateStatus: isCompleted
      ? initiator
      : initiator || isOwner || isAssignee || isReviewer || isResolver,
    canReassign: !isCompleted && (initiator || isOwner || isAssignee),
    canComment: true,
  };
};

const withTaskPermissions = (task: any, actor: TTaskActor) => ({
  ...(typeof task.toObject === 'function' ? task.toObject() : task),
  myPermissions: buildTaskPermissions(
    task,
    actor,
    isTaskInitiator(task, actor),
  ),
});

const historyActor = (actor: TTaskActor) => ({
  actorUser: actor.userId,
  actorMember: actor.member?._id,
  actorName: actor.name,
  createdAt: new Date(),
});

// A member a task can be handed to: same vendor, not removed, active
const getAssignableMember = async (task: TTask, memberId: string) => {
  if (!mongoose.Types.ObjectId.isValid(memberId)) {
    throw new AppError(400, 'Invalid team member ID');
  }

  const member = await TeamMember.findOne({
    _id: memberId,
    vendor: idOf(task.vendor),
    isDeleted: false,
  });

  if (!member) {
    throw new AppError(404, 'Team member not found in this team');
  }

  if (!member.isActive) {
    throw new AppError(400, 'This team member is currently inactive');
  }

  return member;
};

// In-app notification to the people following a task, minus the person acting
const notifyTaskPeople = async (
  task: TTask & { _id?: unknown },
  actor: TTaskActor,
  message: string,
  description: string,
  excludeUserIds: (string | undefined)[] = [],
) => {
  const receivers = new Set<string>();

  const memberIds = [idOf(task.assignTeamMember), idOf(task.assignor)].filter(
    (id): id is string => !!id,
  );

  if (memberIds.length > 0) {
    const members = await TeamMember.find({ _id: { $in: memberIds } })
      .select('user')
      .lean();
    members.forEach((m) => m.user && receivers.add(String(m.user)));
  }

  // The business owner is notified under the vendor id (same as bookings)
  const initiatorIsOwner = !task.assignor;
  if (initiatorIsOwner && actor.role !== 'vendor') {
    receivers.add(idOf(task.vendor) as string);
  } else if (task.initiatorUser && !initiatorIsOwner) {
    receivers.add(idOf(task.initiatorUser) as string);
  }

  receivers.delete(actor.userId);
  excludeUserIds.forEach((id) => id && receivers.delete(id));

  receivers.forEach((receiver) => {
    NotificationServices.insertNotificationIntoDB({
      receiver,
      message,
      description,
      reference: task._id,
      model_type: ModeType.Task,
    }).catch((err) => console.error('Notification error:', err));
  });
};

const createTaskIntoDB = async (payload: TTask, user: JwtPayload) => {
  const actor = await resolveTaskActor(user);
  const vendor = actor.vendorId ?? idOf(payload.vendor);

  if (!vendor) {
    throw new AppError(400, 'Vendor Id is required');
  }

  const assignedMember = await getAssignableMember(
    { vendor } as unknown as TTask,
    String(payload.assignTeamMember),
  );

  // The creator is the initiator — never taken from the request body
  const result = await Task.create({
    vendor,
    title: payload.title,
    description: payload.description,
    date: payload.date,
    time: payload.time,
    reviewers: payload.reviewers,
    status: payload.status,
    assignTeamMember: assignedMember._id,
    assignor: actor.member?._id ?? null,
    initiatorUser: actor.userId,
    history: [
      {
        action: 'created',
        ...historyActor(actor),
        toMember: assignedMember._id,
      },
    ],
  });
  if (!result) {
    throw new AppError(400, 'Failed to create task');
  }

  const assignorName = actor.name;

  if (assignedMember.user && String(assignedMember.user) !== actor.userId) {
    NotificationServices.insertNotificationIntoDB({
      receiver: assignedMember.user,
      message: `You've been assigned a new task: "${result.title}"`,
      description: `Assigned by ${assignorName}`,
      reference: result._id,
      model_type: ModeType.Task,
    }).catch((err) => console.error('Notification error:', err));
  }

  if (assignedMember.email) {
    sendEmail(
      assignedMember.email,
      `📌 New Task Assigned — ${result.title}`,
      taskAssignedTemplate(
        result.title,
        memberName(assignedMember),
        assignorName,
        new Date().getFullYear(),
      ),
    ).catch((err) => console.error('Email error:', err));
  }

  return result;
};

const getAllTasksFromDB = async (
  query: Record<string, unknown>,
  user: JwtPayload,
) => {
  const { vendor, ...filters } = query;

  if (!vendor || !mongoose.Types.ObjectId.isValid(vendor as string)) {
    throw new AppError(400, 'Invalid vendor ID');
  }

  const taskQuery = Task.find({ vendor, isDeleted: false })
    .populate('vendor')
    .populate(TASK_POPULATE);

  const queryBuilder = new QueryBuilder(taskQuery, filters)
    .search(taskSearchableFields)
    .filter()
    .sort()
    .paginate()
    .fields();

  const meta = await queryBuilder.countTotal();
  const tasks = await queryBuilder.modelQuery;

  const actor = await resolveTaskActor(user);
  const result = tasks.map((task) => withTaskPermissions(task, actor));

  return { meta, result };
};

const getTasksByTeamMemberIdFromDB = async (
  userId: string,
  query: Record<string, unknown>,
  user: JwtPayload,
) => {
  if (!mongoose.Types.ObjectId.isValid(userId)) {
    throw new AppError(400, 'Invalid user ID');
  }

  const teamMember = await TeamMember.findOne({
    user: userId,
    isDeleted: false,
  });

  if (!teamMember) {
    throw new AppError(404, 'Team member not found for this user');
  }

  // Everything this member is, or has been, part of: tasks they hold now,
  // tasks they started, tasks they handed on, and tasks they review or unblock.
  const taskQuery = Task.find({
    isDeleted: false,
    $or: [
      { assignTeamMember: teamMember._id },
      { assignor: teamMember._id },
      { initiatorUser: userId },
      { 'history.fromMember': teamMember._id },
      { reviewers: teamMember._id },
      { 'blockedInfo.resolver': teamMember._id },
    ],
  })
    .populate('vendor')
    .populate(TASK_POPULATE);

  const queryBuilder = new QueryBuilder(taskQuery, query)
    .search(taskSearchableFields)
    .filter()
    .sort()
    .paginate()
    .fields();

  const meta = await queryBuilder.countTotal();
  const tasks = await queryBuilder.modelQuery;

  const actor = await resolveTaskActor(user);
  const result = tasks.map((task) => withTaskPermissions(task, actor));

  return { meta, result };
};

const getTaskByIdFromDB = async (id: string, user: JwtPayload) => {
  const result = await Task.findById(id)
    .populate('vendor')
    .populate(TASK_POPULATE);

  if (!result) {
    throw new AppError(404, 'This Task not found');
  }

  if (result.isDeleted === true) {
    throw new AppError(400, 'This task has been deleted');
  }

  const actor = await resolveTaskActor(user);

  return {
    ...result.toObject(),
    myPermissions: buildTaskPermissions(
      result,
      actor,
      await canActAsInitiator(result, actor),
    ),
  };
};

const EDITABLE_TASK_FIELDS = ['title', 'description', 'date', 'time'] as const;

// Editing the task itself is the initiator's job. Changing `assignTeamMember`
// here is a handoff, which the current assignee may also do.
const updateTaskIntoDB = async (
  id: string,
  user: JwtPayload,
  payload: Partial<TTask> & { reason?: string },
) => {
  const isTaskExists = await Task.findById(id);

  if (!isTaskExists) {
    throw new AppError(404, 'This task not exists');
  }

  if (isTaskExists.isDeleted === true) {
    throw new AppError(400, 'This task has been deleted');
  }

  const actor = await resolveTaskActor(user);
  assertTaskBelongsToActorVendor(isTaskExists, actor);
  const initiator = await canActAsInitiator(isTaskExists, actor);

  // Only values that really differ count as an edit, so a form that sends the
  // whole task back unchanged along with a new assignee is still just a handoff.
  const changes: { field: string; from?: unknown; to?: unknown }[] = [];
  const update: Record<string, unknown> = {};

  for (const field of EDITABLE_TASK_FIELDS) {
    const next = payload[field];
    if (next !== undefined && next !== isTaskExists[field]) {
      changes.push({ field, from: isTaskExists[field], to: next });
      update[field] = next;
    }
  }

  if (payload.reviewers !== undefined) {
    const current = (isTaskExists.reviewers ?? []).map(idOf).sort().join(',');
    const next = payload.reviewers.map(idOf).sort().join(',');
    if (current !== next) {
      changes.push({ field: 'reviewers' });
      update.reviewers = payload.reviewers;
    }
  }

  const newAssigneeId = idOf(payload.assignTeamMember);
  const isReassignment =
    !!newAssigneeId && newAssigneeId !== idOf(isTaskExists.assignTeamMember);

  if (changes.length > 0 && !initiator) {
    throw new AppError(403, 'Only the task initiator can edit this task');
  }

  if (isReassignment) {
    await handOffTask(isTaskExists, actor, initiator, {
      assignTeamMember: newAssigneeId as string,
      reason: payload.reason,
    });
  }

  if (changes.length > 0) {
    await Task.findByIdAndUpdate(
      id,
      {
        ...update,
        $push: {
          history: { action: 'updated', ...historyActor(actor), changes },
        },
      },
      { runValidators: true },
    );

    await notifyTaskPeople(
      isTaskExists,
      actor,
      `Task updated: "${isTaskExists.title}"`,
      `${actor.name} updated the ${changes.map((c) => c.field).join(', ')}`,
    );
  }

  const updatedTask = await Task.findById(id).populate(TASK_POPULATE);

  if (!updatedTask) {
    throw new AppError(400, 'Task update failed');
  }

  return withTaskPermissions(updatedTask, actor);
};

// Hand the task to another team member. The task stays open: the new assignee
// gets exactly the same options (status, comment, reassign) as the previous one.
const handOffTask = async (
  task: HydratedDocument<TTask>,
  actor: TTaskActor,
  initiator: boolean,
  payload: { assignTeamMember: string; reason?: string },
) => {
  const { isOwner, isAssignee } = getTaskRoles(task, actor);

  if (!initiator && !isOwner && !isAssignee) {
    throw new AppError(
      403,
      'Only the current assignee or the task initiator can reassign this task',
    );
  }

  if (isTaskClosed(task)) {
    throw new AppError(
      400,
      `This task is closed (${task.status}). The initiator must reopen it before it can be reassigned.`,
    );
  }

  const previousAssigneeId = idOf(task.assignTeamMember);

  if (previousAssigneeId === String(payload.assignTeamMember)) {
    throw new AppError(400, 'This task is already assigned to this member');
  }

  const newAssignee = await getAssignableMember(task, payload.assignTeamMember);
  const reason = payload.reason?.trim() || undefined;

  const result = await Task.findByIdAndUpdate(
    task._id,
    {
      assignTeamMember: newAssignee._id,
      $push: {
        history: {
          action: 'reassigned',
          ...historyActor(actor),
          fromMember: previousAssigneeId,
          toMember: newAssignee._id,
          reason,
        },
      },
    },
    { new: true, runValidators: true },
  ).populate(TASK_POPULATE);

  if (!result) {
    throw new AppError(400, 'Task reassignment failed');
  }

  const newAssigneeName = memberName(newAssignee);

  // The new assignee is told directly…
  if (newAssignee.user && String(newAssignee.user) !== actor.userId) {
    NotificationServices.insertNotificationIntoDB({
      receiver: newAssignee.user,
      message: `A task has been reassigned to you: "${task.title}"`,
      description: reason
        ? `Reassigned by ${actor.name}. Reason: ${reason}`
        : `Reassigned by ${actor.name}`,
      reference: task._id,
      model_type: ModeType.Task,
    }).catch((err) => console.error('Notification error:', err));
  }

  if (newAssignee.email) {
    sendEmail(
      newAssignee.email,
      `📌 Task Reassigned to You — ${task.title}`,
      taskAssignedTemplate(
        task.title,
        newAssigneeName,
        actor.name,
        new Date().getFullYear(),
      ),
    ).catch((err) => console.error('Email error:', err));
  }

  // …and the initiator and the previous assignee can see where it went.
  // (`task` still holds the previous assignee here.)
  await notifyTaskPeople(
    task,
    actor,
    `Task reassigned: "${task.title}"`,
    reason
      ? `${actor.name} reassigned this task to ${newAssigneeName}. Reason: ${reason}`
      : `${actor.name} reassigned this task to ${newAssigneeName}`,
    [idOf(newAssignee.user)], // already told above
  );

  return result;
};

const reassignTaskIntoDB = async (
  id: string,
  user: JwtPayload,
  payload: { assignTeamMember: string; reason?: string },
) => {
  const task = await Task.findById(id);

  if (!task) {
    throw new AppError(404, 'This task is not found');
  }

  if (task.isDeleted === true) {
    throw new AppError(400, 'This task has been deleted');
  }

  const actor = await resolveTaskActor(user);
  assertTaskBelongsToActorVendor(task, actor);
  const initiator = await canActAsInitiator(task, actor);

  const result = await handOffTask(task, actor, initiator, payload);

  return withTaskPermissions(result, actor);
};

// Feedback on a task without changing its status
const addTaskCommentIntoDB = async (
  id: string,
  user: JwtPayload,
  payload: { text: string },
) => {
  const task = await Task.findById(id);

  if (!task) {
    throw new AppError(404, 'This task is not found');
  }

  if (task.isDeleted === true) {
    throw new AppError(400, 'This task has been deleted');
  }

  const text = payload.text?.trim();
  if (!text) {
    throw new AppError(400, 'Comment text is required');
  }

  const actor = await resolveTaskActor(user);
  assertTaskBelongsToActorVendor(task, actor);

  const result = await Task.findByIdAndUpdate(
    id,
    {
      $push: {
        notes: {
          text,
          status: task.status,
          author: actor.member?._id,
          authorUser: actor.userId,
          authorName: actor.name,
          createdAt: new Date(),
        },
        history: {
          action: 'commented',
          ...historyActor(actor),
          text,
        },
      },
    },
    { new: true, runValidators: true },
  ).populate(TASK_POPULATE);

  await notifyTaskPeople(
    task,
    actor,
    `New comment on task: "${task.title}"`,
    `${actor.name}: ${text}`,
  );

  return result ? withTaskPermissions(result, actor) : result;
};

const updateTaskStatusIntoDB = async (
  id: string,
  user: JwtPayload,
  payload: {
    status: string;
    note?: string;
    blockedInfo?: { reason: string; resolver: string };
    reviewers?: string[];
  },
) => {
  const isTaskExists = await Task.findById(id);

  if (!isTaskExists) {
    throw new AppError(404, 'This task is not found');
  }

  if (isTaskExists.isDeleted === true) {
    throw new AppError(400, 'This task has been deleted');
  }

  const actor = await resolveTaskActor(user);
  assertTaskBelongsToActorVendor(isTaskExists, actor);

  const initiator = await canActAsInitiator(isTaskExists, actor);
  const { isOwner, isAssignee, isReviewer, isResolver } = getTaskRoles(
    isTaskExists,
    actor,
  );

  // Whoever currently holds the task can move it; so can the people tagged
  // on it (reviewers, resolver), the initiator and the business owner.
  if (!initiator && !isOwner && !isAssignee && !isReviewer && !isResolver) {
    throw new AppError(
      403,
      'Only the current assignee, a tagged reviewer or resolver, or the task initiator can update this task',
    );
  }

  // Closing a task (Done / Obsolete) — and reopening a closed one — is the
  // initiator's call. Everyone else hands it back with "Needs Review".
  if (CLOSED_TASK_STATUSES.includes(payload.status) && !initiator) {
    throw new AppError(
      403,
      `Only the task initiator can mark this task as ${payload.status}. Move it to "Needs Review" to hand it back for sign-off.`,
    );
  }

  if (isTaskClosed(isTaskExists) && !initiator) {
    throw new AppError(
      403,
      `This task is closed (${isTaskExists.status}). Only the task initiator can reopen it.`,
    );
  }

  // Je manush status change korche, tar naam notification/email e dekhanor jonno
  const authorId = actor.member?._id;
  const taggedByName = actor.name;

  const updateData: any = {
    status: payload.status,
  };

  // Status "Blocked/Dependencies" -> blockedInfo set kora, taggedAt auto set
  if (payload.status === 'Blocked/Dependencies') {
    if (!payload.blockedInfo?.reason || !payload.blockedInfo?.resolver) {
      throw new AppError(
        400,
        'reason and resolver are required to block a task',
      );
    }

    const resolver = await TeamMember.findOne({
      _id: payload.blockedInfo.resolver,
      isDeleted: false,
    });

    if (!resolver) {
      throw new AppError(404, 'Resolver not found');
    }

    updateData.blockedInfo = {
      reason: payload.blockedInfo.reason,
      resolver: payload.blockedInfo.resolver,
      taggedAt: new Date(),
    };

    // Notification + Email - resolver-ke pathano
    if (resolver.user) {
      NotificationServices.insertNotificationIntoDB({
        receiver: resolver.user,
        message: `You've been tagged to resolve a blocked task: "${isTaskExists.title}"`,
        description: payload.blockedInfo.reason,
        reference: isTaskExists._id,
        model_type: ModeType.Task,
      }).catch((err) => console.error('Notification error:', err));
    }

    if (resolver.email) {
      sendEmail(
        resolver.email,
        `🚧 Task Blocked — Your help is needed`,
        taskBlockedTemplate(
          isTaskExists.title,
          `${resolver.firstName} ${resolver.lastName}`,
          taggedByName,
          payload.blockedInfo.reason,
          new Date().getFullYear(),
        ),
      ).catch((err) => console.error('Email error:', err));
    }
  }

  // Aage blocked chilo, ekhon onno status-e jacche -> resolvedAt set kora
  if (
    isTaskExists.status === 'Blocked/Dependencies' &&
    payload.status !== 'Blocked/Dependencies' &&
    isTaskExists.blockedInfo
  ) {
    updateData['blockedInfo.resolvedAt'] = new Date();
  }

  // ✅ Owner-ke reviewer hisebe select kora hoyeche kina, seta track korar jonno
  let ownerReviewerId: string | null = null;

  // Status "Needs Review" -> the task goes back for sign-off. The initiator
  // is always told (see the notification after the update); naming extra
  // reviewers is optional.
  if (payload.status === 'Needs Review' && payload.reviewers?.length) {
    // ✅ Owner (vendor) ke reviewer id gulor moddhe theke alada kora
    const vendorIdStr = isTaskExists.vendor.toString();
    const isOwnerSelected = payload.reviewers.includes(vendorIdStr);
    const teamMemberReviewerIds = payload.reviewers.filter(
      (rid) => rid !== vendorIdStr,
    );

    let reviewerRecords: any[] = [];

    // ✅ Baki (team member) reviewer gulo age jevabe validate hoto, sheivabei hobe
    if (teamMemberReviewerIds.length > 0) {
      reviewerRecords = await TeamMember.find({
        _id: { $in: teamMemberReviewerIds },
        isDeleted: false,
      });

      if (reviewerRecords.length !== teamMemberReviewerIds.length) {
        throw new AppError(400, 'One or more reviewers not found');
      }

      const invalidReviewers = reviewerRecords.filter(
        (member) => member.role !== 'manager' && member.role !== 'supervisor',
      );

      if (invalidReviewers.length > 0) {
        throw new AppError(
          400,
          'Only manager or supervisor can be assigned as reviewer',
        );
      }
    }

    // ✅ Owner-ke shomporke validate kora ebong notification/email pathano
    if (isOwnerSelected) {
      const ownerData = await Vendor.findById(vendorIdStr);

      if (!ownerData) {
        throw new AppError(404, 'Vendor (business owner) not found');
      }

      ownerReviewerId = vendorIdStr;

      // Email pathano
      if (ownerData.email) {
        sendEmail(
          ownerData.email,
          `📝 Review Requested — ${isTaskExists.title}`,
          taskReviewTemplate(
            isTaskExists.title,
            `${ownerData.firstName} ${ownerData.lastName}`,
            taggedByName,
            new Date().getFullYear(),
          ),
        ).catch((err) => console.error('Owner email error:', err));
      }

      // ✅ In-app notification — booking notification-er moto pattern follow kora,
      // sorasori vendorId babohar kora hocche (Vendor.userId na)
      NotificationServices.insertNotificationIntoDB({
        receiver: vendorIdStr,
        message: `You've been tagged to review the task: "${isTaskExists.title}"`,
        description: `Tagged by ${taggedByName}`,
        reference: isTaskExists._id,
        model_type: ModeType.Task,
      }).catch((err) => console.error('Owner notification error:', err));
    }

    // Shob reviewer id (owner + team member) database e store kora
    updateData.reviewers = payload.reviewers;

    // Notification + Email - protiti team-member reviewer-ke pathano
    reviewerRecords.forEach((reviewer) => {
      if (reviewer.user) {
        NotificationServices.insertNotificationIntoDB({
          receiver: reviewer.user,
          message: `You've been tagged to review the task: "${isTaskExists.title}"`,
          description: `Tagged by ${taggedByName}`,
          reference: isTaskExists._id,
          model_type: ModeType.Task,
        }).catch((err) => console.error('Notification error:', err));
      }

      if (reviewer.email) {
        sendEmail(
          reviewer.email,
          `📝 Review Requested — ${isTaskExists.title}`,
          taskReviewTemplate(
            isTaskExists.title,
            `${reviewer.firstName} ${reviewer.lastName}`,
            taggedByName,
            new Date().getFullYear(),
          ),
        ).catch((err) => console.error('Email error:', err));
      }
    });
  }

  const note = payload.note?.trim();
  const statusChanged = isTaskExists.status !== payload.status;
  const push: Record<string, unknown> = {};

  if (note) {
    push.notes = {
      text: note,
      status: payload.status,
      author: authorId,
      authorUser: actor.userId,
      authorName: actor.name,
      createdAt: new Date(),
    };
  }

  // Every status change, and every note, goes on the task's timeline
  if (statusChanged || note) {
    push.history = {
      action: statusChanged ? 'status_changed' : 'commented',
      ...historyActor(actor),
      ...(statusChanged && {
        fromStatus: isTaskExists.status,
        toStatus: payload.status,
      }),
      text: note,
      reason:
        payload.status === 'Blocked/Dependencies'
          ? payload.blockedInfo?.reason
          : undefined,
    };
  }

  if (Object.keys(push).length > 0) {
    updateData.$push = push;
  }

  const result = await Task.findByIdAndUpdate(id, updateData, {
    new: true,
    runValidators: true,
  }).populate(TASK_POPULATE);

  if (!result) {
    throw new AppError(400, 'Task status update failed');
  }

  // Keep the initiator and the current assignee in the loop
  if (statusChanged) {
    await notifyTaskPeople(
      isTaskExists,
      actor,
      payload.status === 'Done'
        ? `Task completed: "${isTaskExists.title}"`
        : payload.status === 'Obsolete'
          ? `Task closed as obsolete: "${isTaskExists.title}"`
          : payload.status === 'Needs Review'
            ? `Task ready for review: "${isTaskExists.title}"`
            : `Task status updated: "${isTaskExists.title}"`,
      `${actor.name} moved this task from "${isTaskExists.status}" to "${payload.status}"${note ? `. Note: ${note}` : ''}`,
    );
  } else if (note) {
    await notifyTaskPeople(
      isTaskExists,
      actor,
      `New comment on task: "${isTaskExists.title}"`,
      `${actor.name}: ${note}`,
    );
  }

  const taskWithPermissions = withTaskPermissions(result, actor);

  // ✅ Owner reviewer hisebe thakle, "reviewers" populate e tar entry
  // missing thakbe (karon owner TeamMember collection e nei) —
  // tai eta manually actual owner data diye thik kora hocche
  if (ownerReviewerId) {
    const ownerVendor = await Vendor.findById(ownerReviewerId).select(
      'firstName lastName email',
    );

    if (ownerVendor) {
      const ownerAsReviewerShape = {
        _id: ownerVendor._id,
        firstName: ownerVendor.firstName,
        lastName: ownerVendor.lastName,
        email: ownerVendor.email,
        role: 'owner',
      };

      taskWithPermissions.reviewers = [
        ...(taskWithPermissions.reviewers ?? []).filter(
          (r: any) => r && idOf(r) !== ownerReviewerId,
        ),
        ownerAsReviewerShape,
      ];
    }
  }

  return taskWithPermissions;
};

const deleteTaskFromDB = async (id: string, user: JwtPayload) => {
  const isTaskExists = await Task.findById(id);

  if (!isTaskExists) {
    throw new AppError(404, 'Task not found');
  }

  const actor = await resolveTaskActor(user);
  assertTaskBelongsToActorVendor(isTaskExists, actor);

  if (
    actor.role !== 'vendor' &&
    !(await canActAsInitiator(isTaskExists, actor))
  ) {
    throw new AppError(
      403,
      'Only the task initiator or the business owner can delete this task',
    );
  }

  const result = await Task.findByIdAndUpdate(
    id,
    { isDeleted: true },
    { new: true },
  );
  if (!result) {
    throw new AppError(400, 'Failed to delete task');
  }

  return result;
};

export const TaskServices = {
  createTaskIntoDB,
  getAllTasksFromDB,
  getTaskByIdFromDB,
  getTasksByTeamMemberIdFromDB,
  updateTaskIntoDB,
  updateTaskStatusIntoDB,
  reassignTaskIntoDB,
  addTaskCommentIntoDB,
  deleteTaskFromDB,
};
