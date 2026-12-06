import { z } from 'zod';
import { TaskStatus } from './task.constant';

const createTaskValidationSchema = z.object({
  body: z.object({
    title: z.string({
      required_error: 'Title is required',
    }),

    description: z.string({
      required_error: 'Description is required',
    }),

    date: z.string({
      required_error: 'Date is required',
    }),

    time: z.string({
      required_error: 'Time is required',
    }),

    assignor: z.string().optional(),

    assignTeamMember: z.string({
      required_error: 'Team member is required',
    }),

    reviewers: z.array(z.string()).optional(),
  }),
});

const updateTaskValidationSchema = z.object({
  body: z.object({
    title: z
      .string({
        required_error: 'Title is required',
      })
      .optional(),

    description: z
      .string({
        required_error: 'Description is required',
      })
      .optional(),

    date: z
      .string({
        required_error: 'Date is required',
      })
      .optional(),

    time: z
      .string({
        required_error: 'Time is required',
      })
      .optional(),

    assignor: z
      .string({
        required_error: 'Assignor is required',
      })
      .optional(),

    assignTeamMember: z
      .string({
        required_error: 'Team member is required',
      })
      .optional(),

    reviewers: z.array(z.string()).optional(),

    // Why the task is being handed over, when assignTeamMember changes
    reason: z.string().optional(),
  }),
});

const reassignTaskValidationSchema = z.object({
  body: z.object({
    assignTeamMember: z
      .string({
        required_error: 'Team member is required',
      })
      .min(1, 'Team member is required'),

    reason: z
      .string({
        required_error: 'Reason for reassignment is required',
      })
      .trim()
      .min(1, 'Reason for reassignment is required'),
  }),
});

const updateTaskStatusValidationSchema = z.object({
  body: z
    .object({
      status: z.enum([...TaskStatus] as [string, ...string[]]),
      note: z.string().optional(),
      blockedInfo: z
        .object({
          reason: z.string({
            required_error: 'Reason is required when task is blocked',
          }),
          resolver: z.string({
            required_error: 'Resolver is required when task is blocked',
          }),
        })
        .optional(),
      reviewers: z.array(z.string()).optional(),
    })
    .refine(
      (data) => data.status !== 'Blocked/Dependencies' || !!data.blockedInfo,
      {
        message:
          'blockedInfo (reason, resolver) is required when status is Blocked/Dependencies',
        path: ['blockedInfo'],
      },
    ),
});

const addNoteValidationSchema = z.object({
  body: z.object({
    text: z
      .string({
        required_error: 'Note text is required',
      })
      .trim()
      .min(1, 'Note text is required'),
    status: z.enum([...TaskStatus] as [string, ...string[]]).optional(),
  }),
});

export const TaskValidations = {
  createTaskValidationSchema,
  updateTaskValidationSchema,
  reassignTaskValidationSchema,
  updateTaskStatusValidationSchema,
  addNoteValidationSchema,
};
