#:property PublishAot=false
// Run with the path to a compiled ACE.Server.dll. No server or database is needed.
using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.Loader;
using System.Threading.Tasks;

var file = Path.GetFullPath(args[0]);
var directory = Path.GetDirectoryName(file)!;
AssemblyLoadContext.Default.Resolving += (context, name) =>
{
    var dependency = Path.Combine(directory, name.Name + ".dll");
    return File.Exists(dependency) ? context.LoadFromAssemblyPath(dependency) : null;
};
var server = AssemblyLoadContext.Default.LoadFromAssemblyPath(file);
var type = server.GetType("ACE.Server.Managers.GuidManager")!
    .GetNestedType("DynamicGuidAllocator", BindingFlags.NonPublic)!;

// Isolate the allocator from its database constructor. Run the actual
// queue operations, advancing the test entries past the six-hour delay.
var instance = RuntimeHelpers.GetUninitializedObject(type);
var queue = new Queue<Tuple<DateTime, uint>>();
FieldInfo? Field(string name) => type.GetField(name, BindingFlags.NonPublic | BindingFlags.Instance);
Field("recycledGuids")!.SetValue(instance, queue);
Field("pendingRecycle")?.SetValue(instance, new HashSet<uint>());
Field("availableIDs")!.SetValue(instance, new LinkedList<(uint, uint)>());
Field("max")!.SetValue(instance, uint.MaxValue);
Field("current")!.SetValue(instance, 0x81000000u);
var recycle = type.GetMethod("Recycle")!.CreateDelegate<Action<uint>>(instance);
var allocate = type.GetMethod("Alloc")!.CreateDelegate<Func<uint>>(instance);

void Advance()
{
    for (var i = queue.Count; i > 0; i--)
    {
        var entry = queue.Dequeue();
        queue.Enqueue(Tuple.Create(entry.Item1.AddHours(-7), entry.Item2));
    }
}
void Check(bool ok, string why)
{
    if (!ok) throw new InvalidOperationException(why);
}

uint first = 0x80001A7C, second = 0x80001A7D;
Parallel.For(0, 2, _ => recycle(first));
recycle(second);
Check(allocate() == 0x81000000, "A new return bypassed the cooling period");
Advance();
var a = allocate();
var b = allocate();
Console.WriteLine($"Allocated {a:X8} and {b:X8}");
_ = new Dictionary<uint, string> { { a, "first" }, { b, "next" } };
Check(a == first && b == second && queue.Count == 0, "Broken queue order or count");
recycle(first);
Advance();
Check(allocate() == first, "A later legitimate return was lost");
Console.WriteLine("Passed concurrent return, delay, order, uniqueness and later reuse");
