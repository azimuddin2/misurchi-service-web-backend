import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { TaskServices } from './task.service';
import { Request, Response } from 'express';

const createTask = catchAsync(async (req: Request, res: Response) => {
  const result = await TaskServices.createTaskIntoDB(req.body, req.user);

  sendResponse(res, {
    statusCode: 201,
    success: true,
    message: 'Task add successfully',
    data: result,
  });
});

const getAllTasks = catchAsync(async (req: Request, res: Response) => {
  const result = await TaskServices.getAllTasksFromDB(req.query, req.user);

  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: 'Task retrieved successfully',
    meta: result.meta,
    data: result.result,
  });
});

const getTasksByTeamMemberId = catchAsync(
  async (req: Request, res: Response) => {
    const { userId } = req.params;
    const result = await TaskServices.getTasksByTeamMemberIdFromDB(
      userId,
      req.query,
      req.user,
    );
    sendResponse(res, {
      statusCode: 200,
      success: true,
      message: 'Tasks fetched successfully',
      meta: result.meta,
      data: result.result,
    });
  },
);

const getTaskById = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;
  const result = await TaskServices.getTaskByIdFromDB(id, req.user);

  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: 'Task retrieved successfully',
    data: result,
  });
});

const updateTask = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;
  const result = await TaskServices.updateTaskIntoDB(id, req.user, req.body);

  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: 'Task has been updated successfully.',
    data: result,
  });
});

const updateTaskStatus = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;

  const payload = {
    status: req.body.status,
    note: req.body.note,
    blockedInfo: req.body.blockedInfo,
    reviewers: req.body.reviewers,
  };

  const result = await TaskServices.updateTaskStatusIntoDB(
    id,
    req.user,
    payload,
  );

  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: 'Status updated successfully.',
    data: result,
  });
});

const reassignTask = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;
  const result = await TaskServices.reassignTaskIntoDB(id, req.user, {
    assignTeamMember: req.body.assignTeamMember,
    reason: req.body.reason,
  });

  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: 'Task reassigned successfully.',
    data: result,
  });
});

const addTaskComment = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;
  const result = await TaskServices.addTaskCommentIntoDB(id, req.user, {
    text: req.body.text,
  });

  sendResponse(res, {
    statusCode: 201,
    success: true,
    message: 'Comment added successfully.',
    data: result,
  });
});

const deleteTask = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;
  const result = await TaskServices.deleteTaskFromDB(id, req.user);

  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: 'Task deleted successfully',
    data: result,
  });
});

export const TaskControllers = {
  createTask,
  getAllTasks,
  getTasksByTeamMemberId,
  getTaskById,
  updateTask,
  updateTaskStatus,
  reassignTask,
  addTaskComment,
  deleteTask,
};
