# Missing door updates after reconnecting

This optional server patch targets the Dericost fork of ACE at
`d6007f2ca89b90b4b9b306fc60fd999ec16f92c7`. The web client does
not load or install it. A server operator can test it in a separate
checkout before deciding whether to deploy.

## Two ways an update can go missing

Two player objects with the same ID can both have a forward reference
to a door. The door can still send updates to the old player. Removing
that player's reference can then leave the door with no recipients.
Adding the same known object again does nothing.

The player can also know a different instance of a static door with
the same ID. A trace on the local server on 17 December 2026 found
nine uses where the player knew an older instance and the current door
had no link back to the player. All nine broadcasts omitted the opener.
All five uses with a working reverse link included the opener.

After the change the first such repair included the opener in the
broadcast. The client observed the physics update and measured a
crossing 2.5 seconds after use. This is a delivery and passage check
on one approach. It says little about the success rate at other doors.

## Scope

After the existing busy and lock checks, a player's door interaction
checks the reverse reference before motion and state broadcasts. Both
the current player in the physics registry and the door in the player's
active landblock must match. The global physics registry can point to
a second copy of a static door. Only replace an existing known reference
when the static ID, class and object type also match. Preserve the
original visible set membership and pending expiration. Other observers
and normal visibility filtering stay in force. Shared removal methods
compare object references under the write lock so cleanup of an old
object cannot delete its replacement. This check applies to all objects.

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

Thirteen physics tests passed, including the five new observer cases.
They cover stale and missing recipients, cleanup, duplication, a second
observer, a replaced door, an unregistered player, a second static copy,
and pending expiry. The tests exercise in-memory tracking. For a live
comparison, count recipients that remain in range for the timed close
separately. A player who has already left can be absent from that list.
No trace logging is included in this patch.
