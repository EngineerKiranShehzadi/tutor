import { Response } from 'express';
import { ApiResponse } from '../types';

// Send the success.
export const sendSuccess = <T>(
  res: Response,
  message: string,
  data?: T,
  statusCode = 200
): Response =>
  res.status(statusCode).json({ success: true, message, data } as ApiResponse<T>);

// Send the error.
export const sendError = (
  res: Response,
  message: string,
  statusCode = 400,
  errors?: Record<string, string>[]
): Response =>
  res.status(statusCode).json({ success: false, message, errors } as ApiResponse);
