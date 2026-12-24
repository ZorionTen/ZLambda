export class AppError extends Error {
  constructor(message, { statusCode = 500, code, expose = true } = {}) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.expose = expose;
  }
}

export class ValidationError extends AppError {
  constructor(message, options = {}) {
    super(message, { statusCode: 400, code: 'validation_error', expose: true, ...options });
    this.name = 'ValidationError';
  }
}

export class NotFoundError extends AppError {
  constructor(message, options = {}) {
    super(message, { statusCode: 404, code: 'not_found', expose: true, ...options });
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends AppError {
  constructor(message, options = {}) {
    super(message, { statusCode: 409, code: 'conflict', expose: true, ...options });
    this.name = 'ConflictError';
  }
}
