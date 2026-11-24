/**
 * 自动化工具注册
 */

import { toolRegistry } from '../index';
import { aiLocateTool } from './ai-locate-tool';
import { aiActionTool } from './ai-action-tool';
import { extractDataTool } from './extract-data-tool';
import { formFillerTool } from './form-filler';
import { restrictedUrlCheckerTool } from './restricted-url-checker';
import { xiaozhiConfigTool } from './xiaozhi-config-tool';

/**
 * 注册自动化工具
 *
 * 注：原 file_upload_getter / file_uploader 已下线——网页上传统一走
 * browser_upload（scan 感知 + set_files 交互，见 tools/browser/upload-tool.ts）。
 */
export function registerAutomationTools() {
  // 注册AI定位工具
  toolRegistry.register(aiLocateTool);

  // 注册AI操作工具
  toolRegistry.register(aiActionTool);

  // 注册数据提取工具
  toolRegistry.register(extractDataTool);

  // 注册表单填充工具
  toolRegistry.register(formFillerTool);

  // 注册受限URL检查工具
  toolRegistry.register(restrictedUrlCheckerTool);

  // 注册小智配置工具
  toolRegistry.register(xiaozhiConfigTool);
}

// 导出工具类
export { xiaozhiConfigTool, XiaozhiConfigTool } from './xiaozhi-config-tool';
export { restrictedUrlCheckerTool, RestrictedUrlCheckerTool } from './restricted-url-checker';
