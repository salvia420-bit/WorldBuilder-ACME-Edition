# Missing door updates after reconnecting

This optional server patch targets the Dericost fork of ACE at
`d6007f2ca89b90b4b9b306fc60fd999ec16f92c7`. The web client does
not load or install it. A server operator can test it in a separate
checkout before deciding whether to deploy.

## What the isolated test reproduced

Two player objects with the same ID can both have a forward reference
to a door. The door can still send updates to the old player. Removing
that player's reference can then leave the door with no recipients.
Adding the same known object again does nothing. A live pilot observed
an open appraisal while still seeing state 65544. The reproduction
explains one way this could happen. It cannot establish which updates
were sent in that live session.

## Scope

After the existing busy and lock checks, a player's door interaction
checks the reverse reference before motion and state broadcasts. Both
physics objects must be current in the server registry, and the player
must already know this exact door instance. Other observers and normal
visibility filtering stay in force. The shared removal method now takes
the write lock and compares object references so cleanup of an old
session cannot delete its replacement. This removal check applies to
all objects.

The patch does not grant visibility, unlock doors, simulate passage
or change the physics state. The client still waits for the normal
physics update and measures the crossing separately.

## Verification

In an isolated checkout at the revision above, set `PATCH` to the
absolute path of `restore-door-observer.patch` and use the .NET 10 SDK.

```sh
git apply --check "$PATCH"
git apply "$PATCH"
dotnet test Source/ACE.Server.Tests -p:Platform=x64 -c Release --filter 'FullyQualifiedName~Tests.Physics'
```

Eleven physics tests passed, including the three new observer cases.
They cover stale and missing recipients, cleanup, duplication, a second
observer, a replaced door and an unregistered player. They exercise
in-memory tracking. A live comparison should also check delivery of
both the open and timed close updates to the current player and a
bystander, then count physical crossings separately from appraisals.
