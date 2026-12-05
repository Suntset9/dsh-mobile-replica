// Earlier app servers named the fast tier "fast" in the catalog and "priority" on the wire.
export function speedTiers(model) {
  if (Array.isArray(model.serviceTiers)) {
    return model.serviceTiers.filter(t => typeof t?.id === 'string' && t.id && t.id !== 'default')
      .map(({id,name,description}) => ({id,name,description}));
  }
  return (model.additionalSpeedTiers || []).filter(id => id === 'fast' || id === 'ultrafast')
    .map(id => id === 'fast' ? {id:'priority',name:'Fast'} : {id,name:'Ultrafast'});
}

export function nativeModelSettings(selection) {
  if (!selection) return {};
  return {
    model: selection.model,
    ...(selection.reasoningEffort ? {effort:selection.reasoningEffort} : {}),
    ...(Object.hasOwn(selection,'serviceTier') ? {serviceTier:selection.serviceTier ?? 'default'} : {}),
  };
}

export function reportedModelSettings(settings) {
  if (!settings?.model) return;
  return {model:settings.model,effort:settings.effort ?? settings.reasoningEffort,
    ...(Object.hasOwn(settings,'serviceTier') ? {serviceTier:settings.serviceTier} : {})};
}

// Resolve the default for a new thread in the current project. Only return
// choices the connected app server actually offers in its model catalog.
export function defaultModelSettings(rows, config = {}, managed = {}) {
  const wanted = config.model || managed.model;
  const model = rows.find(m => (m.model || m.id) === wanted) || rows.find(m => m.isDefault);
  if (!model) return;
  const effort = config.model_reasoning_effort || managed.modelReasoningEffort;
  const tier = config.service_tier || managed.serviceTier || model.defaultServiceTier;
  return {
    provider:'codex', model:model.model || model.id,
    reasoningEffort:model.supportedReasoningEfforts?.some(e => e.reasoningEffort === effort) ? effort : model.defaultReasoningEffort,
    serviceTier:model.serviceTiers.some(t => t.id === tier) ? tier : 'default',
  };
}
