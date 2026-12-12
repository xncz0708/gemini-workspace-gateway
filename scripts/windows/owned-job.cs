using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
// Only ever called in a dedicated -File wrapper process. Its child inherits the
// job, not its handle. Windows tears down all descendants when the wrapper exits.
public static class GatewayOwnedJob {
 [StructLayout(LayoutKind.Sequential)]
 struct Basic {public long PerProcess,PerJob; public uint Flags; public UIntPtr MinWS,MaxWS; public uint Active; public UIntPtr Affinity; public uint Priority,Scheduling;}
 [StructLayout(LayoutKind.Sequential)]
 struct Io {public ulong ReadOps,WriteOps,OtherOps,ReadBytes,WriteBytes,OtherBytes;}
 [StructLayout(LayoutKind.Sequential)]
 struct Extended {public Basic Basic; public Io Io; public UIntPtr ProcMem,JobMem,PeakProc,PeakJob;}
 [DllImport("kernel32.dll", SetLastError=true,CharSet=CharSet.Unicode)]
 static extern IntPtr CreateJobObject(IntPtr attributes,string name);
 [DllImport("kernel32.dll",SetLastError=true)]
 static extern bool SetInformationJobObject(IntPtr job,int cls,ref Extended v,uint len);
 [DllImport("kernel32.dll",SetLastError=true)]
 static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
 [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
 static IntPtr owner;
 public static void Bind() {
   if (owner!=IntPtr.Zero) throw new InvalidOperationException();
   IntPtr h=CreateJobObject(IntPtr.Zero,null);
   if (h==IntPtr.Zero) throw new Win32Exception();
   Extended e=new Extended(); e.Basic.Flags=0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
   if (!SetInformationJobObject(h,9,ref e,(uint)Marshal.SizeOf(typeof(Extended))) || !AssignProcessToJobObject(h,GetCurrentProcess())) {
     int n=Marshal.GetLastWin32Error(); CloseHandle(h); throw new Win32Exception(n);
   }
   owner=h; // Never close while wrapper is running. No breakaway flags.
 }
}
