// Dead-worker job cleanup requires positive process-death evidence at both checks.
module jobCleanupGuards {
  type Owner = OwnerLive | OwnerDead | OwnerAbsent | OwnerUnknown

  pure def inventoryAllows(owners: Set[Owner]): bool =
    owners.forall(owner => owner == OwnerDead)

  pure def lockedCancelAllows(owner: Owner): bool = owner == OwnerDead

  pure val liveAndDead: Set[Owner] = Set(OwnerLive, OwnerDead)
  pure val deadOnly: Set[Owner] = Set(OwnerDead)
  pure val missingIdentity: Set[Owner] = Set(OwnerAbsent)
  pure val unreadableIdentity: Set[Owner] = Set(OwnerUnknown)

  var owners: Set[Owner]
  var owner: Owner
  action init = all { owners' = deadOnly, owner' = OwnerDead }

  run positiveDeathAuthorizesInventoryTest =
    init.expect(
      inventoryAllows(owners) and not(inventoryAllows(liveAndDead)) and lockedCancelAllows(owner)
    )

  run absentIdentityRefusesInventoryTest = init.expect(not(inventoryAllows(missingIdentity)))

  run unknownIdentityRefusesInventoryTest = init.expect(not(inventoryAllows(unreadableIdentity)))

  run lockedRecheckRequiresPositiveDeathTest = init.expect(all {
    lockedCancelAllows(OwnerDead),
    not(lockedCancelAllows(OwnerLive)),
    not(lockedCancelAllows(OwnerAbsent)),
    not(lockedCancelAllows(OwnerUnknown)),
  })
}
