import { model, Schema } from 'mongoose';
import { TTask } from './task.interface';
import { TaskStatus } from './task.constant';

const taskSchema = new Schema<TTask>(
  {
    vendor: {
      type: Schema.Types.ObjectId,
      required: [true, 'Vendor Id is required'],
      ref: 'Vendor',
    },
    title: {
      type: String,
      required: true,
    },
    description: {
      type: String,
      required: true,
    },
    date: {
      type: String,
      required: true,
    },
    time: {
      type: String,
      required: true,
    },
    initiatorUser: {
      type: Schema.Types.ObjectId,
      ref: 'User',
    },
    assignor: {
      type: Schema.Types.ObjectId,
      ref: 'TeamMember',
      default: null,
    },
    assignTeamMember: {
      type: Schema.Types.ObjectId,
      required: [true, 'Team member is required'],
      ref: 'TeamMember',
    },
    reviewers: [
      {
        type: Schema.Types.ObjectId,
        ref: 'TeamMember',
      },
    ],
    blockedInfo: {
      reason: {
        type: String,
      },
      resolver: {
        type: Schema.Types.ObjectId,
        ref: 'TeamMember',
      },
      taggedAt: {
        type: Date,
      },
      resolvedAt: {
        type: Date,
      },
    },
    status: {
      type: String,
      enum: {
        values: TaskStatus,
        message: '{VALUE} is not valid',
      },
      default: 'To-Do',
    },
    notes: [
      {
        text: {
          type: String,
          required: true,
        },
        status: {
          type: String,
          required: true,
        },
        author: {
          type: Schema.Types.ObjectId,
          ref: 'TeamMember',
        },
        authorUser: {
          type: Schema.Types.ObjectId,
          ref: 'User',
        },
        authorName: {
          type: String,
        },
        createdAt: {
          type: Date,
          default: Date.now,
        },
      },
    ],
    history: [
      {
        action: {
          type: String,
          enum: [
            'created',
            'updated',
            'reassigned',
            'status_changed',
            'commented',
          ],
          required: true,
        },
        actorUser: {
          type: Schema.Types.ObjectId,
          ref: 'User',
        },
        actorMember: {
          type: Schema.Types.ObjectId,
          ref: 'TeamMember',
        },
        actorName: {
          type: String,
        },
        fromMember: {
          type: Schema.Types.ObjectId,
          ref: 'TeamMember',
        },
        toMember: {
          type: Schema.Types.ObjectId,
          ref: 'TeamMember',
        },
        reason: {
          type: String,
        },
        fromStatus: {
          type: String,
        },
        toStatus: {
          type: String,
        },
        text: {
          type: String,
        },
        changes: [
          {
            _id: false,
            field: { type: String },
            from: { type: Schema.Types.Mixed },
            to: { type: Schema.Types.Mixed },
          },
        ],
        createdAt: {
          type: Date,
          default: Date.now,
        },
      },
    ],
    isDeleted: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: true,
  },
);

export const Task = model<TTask>('Task', taskSchema);
