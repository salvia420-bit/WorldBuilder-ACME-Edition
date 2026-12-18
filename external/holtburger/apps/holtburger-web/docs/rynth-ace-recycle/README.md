# Duplicate dynamic IDs during long ACE runs

Two local runs ended in `GeneratorProfile.ProcessQueue` after more than nine hours. Adding the next spawn to the registry threw a duplicate-key exception. All connected pilots lost the session together.

Returning one dynamic ID twice to the stock allocator reproduces that failure after the six-hour delay. The crash logs do not identify the original caller. The optional [server patch](single-return.patch) records each ID waiting in the recycling queue once, logs duplicate returns and releases that guard when the allocator hands the ID out again. Both operations run under the existing allocator lock. The change leaves the generator, creature tables, spawn caps and timing alone.

## Check the patch

Use a separate checkout of the Dericost ACE fork at `d6007f2ca89b90b4b9b306fc60fd999ec16f92c7` and the .NET 10 SDK. Set `CHECK` to the absolute path of this directory. From the ACE checkout, build the original server first.

```sh
dotnet build Source/ACE.Server -p:Platform=x64 -c Release
DLL="$PWD/Source/ACE.Server/bin/x64/Release/net10.0/ACE.Server.dll"
dotnet run --file "$CHECK/VerifyRecycle.cs" -- "$DLL"
```

The original build prints two identical IDs and fails on the second dictionary insertion. Apply the patch in the test checkout and run the same check again.

```sh
git apply --check "$CHECK/single-return.patch"
git apply "$CHECK/single-return.patch"
dotnet build Source/ACE.Server -p:Platform=x64 -c Release
dotnet run --file "$CHECK/VerifyRecycle.cs" -- "$DLL"
```

The check exercises the compiled allocator in a separate process. It skips the database constructor and ages only its own queue entries. A passing run prints two distinct IDs and checks concurrent returns, the waiting period, allocation order and reuse. The client never applies this patch. A long run with the server warning log is still needed to tell whether duplicate releases explain a particular crash.
