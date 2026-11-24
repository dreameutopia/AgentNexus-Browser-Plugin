/**
 * 真实扩展探针用的 offscreen 文档脚本入口（不是产品代码）。
 *
 * 产品里这个宿主挂在共享的 screen-share-offscreen 文档上（入口见
 * entrypoints/screen-share-offscreen/main.ts）；探针扩展只需要上传暂存这一项
 * 能力，所以直接安装同一个宿主函数——被测代码与产品完全一致。
 */
import { installUploadStagingHost } from '../../../entrypoints/screen-share-offscreen/upload-staging-host';

installUploadStagingHost();
(globalThis as Record<string, unknown>).__anxProbeHostReady = true;
