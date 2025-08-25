import fs from 'fs';
import pino, { multistream } from 'pino';

const level = process.env.LOG_LEVEL || 'info';
const pretty = process.env.LOG_PRETTY === '1';
const logFile = process.env.LOG_FILE;

const streams = [];

// 控制台流
if (pretty) {
  streams.push({
    stream: pino.transport({
      target: 'pino-pretty',
      options: { singleLine: true, translateTime: 'SYS:standard' }
    })
  });
} else {
  streams.push({ stream: process.stdout }); // 纯 JSON
}

// 文件流（可选）
if (logFile) {
  // 确保目录存在
  fs.mkdirSync(new URL(logFile, import.meta.url).pathname, { recursive: true });
  streams.push({ stream: pino.destination({ dest: logFile, sync: false }) });
}

export const logger = pino(
  {
    level,
    base: { service: 'aivis-bookkeeper' }, // 统一基础字段
    timestamp: pino.stdTimeFunctions.isoTime
  },
  multistream(streams)
);