// 通用供应商 / 模型的「身份变更」。
//
// 主数据里没有独立的 ID 字段：供应商的身份就是 name，模型的身份是（供应商 name, 模型 id）。
// 网关的直连勾选、映射目标、订阅用量的自动关联都按这两个字面量引用，所以改名 / 改模型 ID
// 不能按「删旧建新」处理——那样等于换了一条记录，原有引用会静默失效。
//
// 这里把主数据与所有按字面量引用它的本机数据放在一个入口里一起改写：
//   - 网关配置（selection / mappings，见 autoroute.renameAutoRoute*Refs）
//   - 订阅用量的自动关联（items[].commonProvider 与 dismissed 键）
// 已下发到各 agent 的条目是写入时快照（含 baseUrl / key），不跟着改名，下次下发会使用新名字。
const { readCommonProviders, writeCommonProviders } = require("./common");
const autoroute = require("./autoroute");
const subscriptions = require("./subscriptions");
const { t } = require("./i18n");

const trimName = (value) => (typeof value === "string" ? value.trim() : "");

const providerExistsError = (name) => {
  const err = new Error(t("service.provider.exists", { name }));
  err.svcCode = "PROVIDER_EXISTS";
  return err;
};

const modelExistsError = (id) => {
  const err = new Error(t("service.provider.modelExists", { id }));
  err.svcCode = "MODEL_EXISTS";
  return err;
};

const renameCommonProvider = (name, nextName) => {
  const oldName = trimName(name);
  const newName = trimName(nextName);
  if (!oldName || !newName) throw new Error(t("service.provider.nameRequired"));
  if (oldName === newName) return { name: newName, providerRefs: 0, subscriptionRefs: 0 };

  const { providers } = readCommonProviders();
  const idx = providers.findIndex((p) => p && p.name === oldName);
  if (idx === -1) throw new Error(t("service.provider.notFound", { name: oldName }));
  if (providers.some((p) => p && p.name === newName)) throw providerExistsError(newName);

  // renamedFrom 只服务跨设备同步：可移植档会镜像到其他设备，那边本机还挂着旧名字下的
  // API Key / 请求头，靠这份历史把凭据接回新名字（见 portable-sanitize.js）。
  const history = (Array.isArray(providers[idx].renamedFrom) ? providers[idx].renamedFrom : []).filter(
    (name) => typeof name === "string" && name,
  );
  providers[idx] = {
    ...providers[idx],
    name: newName,
    renamedFrom: [...history.slice(-7), oldName],
  };
  writeCommonProviders({ providers });

  // 引用改写失败不回滚改名：主数据已经生效，用户还能再改一次或用页面重新选择。
  let providerRefs = 0;
  let subscriptionRefs = 0;
  try {
    providerRefs = autoroute.renameAutoRouteProviderRefs(oldName, newName);
  } catch (e) {
    console.error("[rename] 改写网关供应商引用失败:", (e && e.message) || e);
  }
  try {
    subscriptionRefs = subscriptions.renameProviderBinding(oldName, newName);
  } catch (e) {
    console.error("[rename] 改写订阅关联失败:", (e && e.message) || e);
  }
  return { name: newName, providerRefs, subscriptionRefs };
};

const renameCommonModel = (providerName, modelId, nextId) => {
  const pName = trimName(providerName);
  const oldId = trimName(modelId);
  const newId = trimName(nextId);
  if (!oldId || !newId) throw new Error(t("service.provider.modelIdRequired"));
  if (oldId === newId) return { id: newId, modelRefs: 0 };

  const { providers } = readCommonProviders();
  const prov = providers.find((p) => p && p.name === pName);
  if (!prov) throw new Error(t("service.provider.notFound", { name: pName }));
  const models = Array.isArray(prov.models) ? prov.models : [];
  const idx = models.findIndex((m) => m && m.id === oldId);
  if (idx === -1) throw new Error(t("service.provider.modelNotFound", { id: oldId }));
  if (models.some((m) => m && m.id === newId)) throw modelExistsError(newId);

  prov.models = models.map((m, i) => (i === idx ? { ...m, id: newId } : m));
  writeCommonProviders({ providers });

  let modelRefs = 0;
  try {
    modelRefs = autoroute.renameAutoRouteModelRefs(pName, oldId, newId);
  } catch (e) {
    console.error("[rename] 改写网关模型引用失败:", (e && e.message) || e);
  }
  return { id: newId, modelRefs };
};

module.exports = {
  renameCommonProvider,
  renameCommonModel,
};
