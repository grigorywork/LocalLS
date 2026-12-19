package com.bitpoint.homeservercontrol;

import com.jcraft.jsch.*;
import org.junit.*;
import org.junit.rules.TemporaryFolder;
import java.io.*;
import java.nio.file.*;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import static org.junit.Assert.*;

public class EmbeddedSftpServerTest {
    @Rule public TemporaryFolder temp=new TemporaryFolder();
    private static KeyPair host;
    private static byte[] clientPrivate;
    private static String clientPublic;
    @BeforeClass public static void keys() throws Exception {
        KeyPairGenerator generator=KeyPairGenerator.getInstance("RSA");generator.initialize(3072);host=generator.generateKeyPair();
        com.jcraft.jsch.KeyPair client=com.jcraft.jsch.KeyPair.genKeyPair(new JSch(),com.jcraft.jsch.KeyPair.RSA,3072);
        ByteArrayOutputStream priv=new ByteArrayOutputStream(),pub=new ByteArrayOutputStream();
        client.writePrivateKey(priv);client.writePublicKey(pub,"test");clientPrivate=priv.toByteArray();clientPublic=pub.toString("UTF-8");client.dispose();
    }
    private Session session(int port,String user,boolean key) throws Exception {
        JSch j=new JSch();if(key)j.addIdentity("test",clientPrivate,null,null);
        Session s=j.getSession(user,"127.0.0.1",port);s.setConfig("StrictHostKeyChecking","no");s.setConfig("PreferredAuthentications",key?"publickey":"password");s.setPassword("unused");s.setTimeout(4000);return s;
    }
    private EmbeddedSftpServer server(Path root) throws Exception {
        EmbeddedSftpServer server=new EmbeddedSftpServer();server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);return server;
    }
    @Test public void publishedBatchArchiveExpandsIntoFilesAndDisappears()throws Exception{
        Path root=temp.newFolder().toPath();
        java.io.ByteArrayOutputStream buffer=new java.io.ByteArrayOutputStream();
        try(java.util.zip.ZipOutputStream zip=new java.util.zip.ZipOutputStream(buffer)){
            for(String[] item:new String[][]{{"one.txt","один"},{"two.txt","два"}}){
                zip.putNextEntry(new java.util.zip.ZipEntry(item[0]));
                zip.write(item[1].getBytes(java.nio.charset.StandardCharsets.UTF_8));
                zip.closeEntry();
            }
        }
        String archive="LocalLS-20261117-101500-0123abcd.localls.zip";
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()){
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);Session s=session(port,"localls",true);s.connect();
            try{ChannelSftp channel=(ChannelSftp)s.openChannel("sftp");channel.connect();
                try{
                    String temporary="/.localls-upload-batch.part";
                    channel.put(new ByteArrayInputStream(buffer.toByteArray()),temporary);
                    channel.rename(temporary,"/"+archive);
                    long deadline=System.currentTimeMillis()+5000;
                    while(!Files.exists(root.resolve("two.txt")) && System.currentTimeMillis()<deadline)Thread.sleep(20);
                    assertEquals("один",new String(Files.readAllBytes(root.resolve("one.txt")),java.nio.charset.StandardCharsets.UTF_8));
                    assertEquals("два",new String(Files.readAllBytes(root.resolve("two.txt")),java.nio.charset.StandardCharsets.UTF_8));
                    assertFalse("The archive must not stay next to its files",Files.exists(root.resolve(archive)));
                    assertFalse(Files.exists(root.resolve(temporary)));
                }finally{channel.disconnect();}
            }finally{s.disconnect();}
        }
    }
    @Test public void simultaneousBatchArchivesPreserveFilesWithTheSameName() throws Exception {
        Path folder = temp.newFolder().toPath();
        int count = 12;
        List<Path> archives = new ArrayList<>();
        Set<String> expected = new HashSet<>();
        for (int index = 0; index < count; index++) {
            String payload = "payload-" + index;
            Path archive = folder.resolve(String.format(java.util.Locale.ROOT, "LocalLS-20261117-101500-%08x.localls.zip", index));
            try (java.util.zip.ZipOutputStream zip = new java.util.zip.ZipOutputStream(Files.newOutputStream(archive))) {
                zip.putNextEntry(new java.util.zip.ZipEntry("shared.txt"));
                zip.write(payload.getBytes(java.nio.charset.StandardCharsets.UTF_8));
                zip.closeEntry();
            }
            archives.add(archive);
            expected.add(payload);
        }
        ExecutorService workers = Executors.newFixedThreadPool(count);
        CountDownLatch start = new CountDownLatch(1);
        List<Future<List<BatchArchive.Published>>> jobs = new ArrayList<>();
        try {
            for (Path archive : archives) {
                jobs.add(workers.submit(() -> {
                    start.await();
                    return BatchArchive.expand(archive);
                }));
            }
            start.countDown();
            for (Future<List<BatchArchive.Published>> job : jobs) assertEquals(1, job.get(10, TimeUnit.SECONDS).size());
        } finally {
            workers.shutdownNow();
        }
        Set<String> actual = new HashSet<>();
        try (DirectoryStream<Path> published = Files.newDirectoryStream(folder, "*.txt")) {
            for (Path file : published) actual.add(Files.readString(file));
        }
        assertEquals(expected, actual);
        for (Path archive : archives) assertFalse(Files.exists(archive));
    }

    @Test public void durableUploadResumesVerifiedPartialWithSameKeyAndRejectsCorruption()throws Exception{
        Path root=temp.newFolder().toPath();byte[] bytes=new byte[512*1024+7];new java.util.Random(291).nextBytes(bytes);
        String temporary=".localls-upload-resume.part";Files.write(root.resolve(temporary),Arrays.copyOf(bytes,131073));
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()){
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            try(SftpClient.TreeSession tree=new SftpClient.TreeSession("127.0.0.1",port,"localls",SshCredentials.key(new String(clientPrivate,"UTF-8"),""),EmbeddedSftpServer.fingerprint(host))){
                long[] first={0};String[] hash={""};
                assertEquals("/resume.bin",tree.writeResumable("/","resume.bin",new ByteArrayInputStream(bytes),bytes.length,(n,total)->{if(n>0&&first[0]==0)first[0]=n;return true;},temporary,"/resume.bin","keep",true,(path,value)->hash[0]=value));
                assertTrue("Upload restarted from byte zero",first[0]>131073);assertArrayEquals(bytes,Files.readAllBytes(root.resolve("resume.bin")));assertFalse(Files.exists(root.resolve(temporary)));
                assertEquals(VerifiedCopy.sha256(new ByteArrayInputStream(bytes)),hash[0]);
                byte[] damaged=Arrays.copyOf(bytes,70000);damaged[123]^=1;Files.write(root.resolve(temporary),damaged);
                try{tree.writeResumable("/","bad.bin",new ByteArrayInputStream(bytes),bytes.length,(n,t)->true,temporary,"/bad.bin","keep",true,null);fail("Damaged prefix accepted");}catch(IOException expected){}
                assertFalse(Files.exists(root.resolve("bad.bin")));assertArrayEquals(damaged,Files.readAllBytes(root.resolve(temporary)));
            }
        }
    }
    @Test public void interruptedResumableUploadClosesHandleAndContinuesOnNewSession()throws Exception{
        Path root=temp.newFolder().toPath();byte[] bytes=new byte[512*1024+3];new java.util.Random(298).nextBytes(bytes);String partial=".localls-upload-retry.part";
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()){
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);String pin=EmbeddedSftpServer.fingerprint(host);SshCredentials key=SshCredentials.key(new String(clientPrivate,"UTF-8"),"");
            InputStream broken=new ByteArrayInputStream(bytes){@Override public synchronized int read(byte[] b,int off,int len){if(pos>=65536)throw new UncheckedIOException(new IOException("Controlled source failure"));return super.read(b,off,Math.min(len,65536-pos));}};
            try(SftpClient.TreeSession tree=new SftpClient.TreeSession("127.0.0.1",port,"localls",key,pin)){
                try{tree.writeResumable("/","retry.bin",broken,bytes.length,(n,t)->true,partial,"/retry.bin","keep",true,null);fail();}catch(UncheckedIOException expected){}
                assertEquals(65536,Files.size(root.resolve(partial)));assertFalse(Files.exists(root.resolve("retry.bin")));
            }
            try(SftpClient.TreeSession tree=new SftpClient.TreeSession("127.0.0.1",port,"localls",key,pin)){
                tree.writeResumable("/","retry.bin",new ByteArrayInputStream(bytes),bytes.length,(n,t)->true,partial,"/retry.bin","keep",true,null);
                assertArrayEquals(bytes,Files.readAllBytes(root.resolve("retry.bin")));assertEquals(1,tree.list("/").size());
            }
        }
    }
    @Test public void userCancelledResumableUploadRetainsOnlyThePartialFile() throws Exception {
        Path root = temp.newFolder().toPath();
        byte[] contents = new byte[256 * 1024 + 3];
        new java.util.Random(391).nextBytes(contents);
        String name = "resumable.bin", target = "/" + name, part = ".localls-upload-cancel.part";
        SshCredentials key = SshCredentials.key(new String(clientPrivate, java.nio.charset.StandardCharsets.UTF_8), "");
        try (EmbeddedSftpServer server = new EmbeddedSftpServer()) {
            int port = server.start("127.0.0.1", 0, "localls", EmbeddedSftpServer.authorizedKey(clientPublic), host, root);
            String pin = EmbeddedSftpServer.fingerprint(host);
            try (SftpClient.TreeSession session = new SftpClient.TreeSession("127.0.0.1", port, "localls", key, pin)) {
                try {
                    session.writeResumable("/", name, new ByteArrayInputStream(contents), contents.length,
                            (done, total) -> done < 65536, part, target, "keep", true, null);
                    fail("Cancelled transfer completed");
                } catch (InterruptedIOException expected) {
                    assertFalse(Files.exists(root.resolve(name)));
                    assertTrue(Files.size(root.resolve(part)) > 0);
                }
            }
            try (SftpClient.TreeSession session = new SftpClient.TreeSession("127.0.0.1", port, "localls", key, pin)) {
                assertEquals(target, session.writeResumable("/", name, new ByteArrayInputStream(contents), contents.length,
                        (done, total) -> true, part, target, "keep", true, null));
            }
            assertArrayEquals(contents, Files.readAllBytes(root.resolve(name)));
            assertFalse(Files.exists(root.resolve(part)));
        }
    }

    @Test public void resumableDownloadRetainsPartialAcrossNetworkLossAndNeverAcceptsBadPrefix()throws Exception{
        Path root=temp.newFolder().toPath();byte[] bytes=new byte[1024*1024+3];new java.util.Random(301).nextBytes(bytes);Files.write(root.resolve("source.bin"),bytes);File partial=temp.newFile();
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()){
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);String pin=EmbeddedSftpServer.fingerprint(host);SshCredentials key=SshCredentials.key(new String(clientPrivate,"UTF-8"),"");
            try(SftpClient.TreeSession tree=new SftpClient.TreeSession("127.0.0.1",port,"localls",key,pin)){
                try{tree.readResumable("/source.bin",partial,(n,total)->{if(n>=65536)try{server.close();}catch(IOException e){throw new UncheckedIOException(e);}return true;});fail("Disconnected download reported success");}catch(IOException|com.jcraft.jsch.SftpException expected){}
            }
            long offset=partial.length();assertTrue(offset>=65536&&offset<bytes.length);int next=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            try(SftpClient.TreeSession tree=new SftpClient.TreeSession("127.0.0.1",next,"localls",key,pin)){
                long[] first={0};tree.readResumable("/source.bin",partial,(n,t)->{if(n>0&&first[0]==0)first[0]=n;return true;});assertTrue(first[0]>offset);assertArrayEquals(bytes,Files.readAllBytes(partial.toPath()));
                byte[] corrupt=Arrays.copyOf(bytes,100000);corrupt[0]^=1;Files.write(partial.toPath(),corrupt);try{tree.readResumable("/source.bin",partial,(n,t)->true);fail("Bad prefix accepted");}catch(IOException expected){}
                assertArrayEquals(corrupt,Files.readAllBytes(partial.toPath()));assertArrayEquals(bytes,Files.readAllBytes(root.resolve("source.bin")));
            }
        }
    }
    @Test public void resumableReplacementPreservesOldFileUntilSuccessfulVerifiedPublication()throws Exception{
        Path root=temp.newFolder().toPath();byte[] old={9,8,7},replacement={1,2,3,4};Files.write(root.resolve("file.bin"),old);
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()){
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            try(SftpClient.TreeSession tree=new SftpClient.TreeSession("127.0.0.1",port,"localls",SshCredentials.key(new String(clientPrivate,"UTF-8"),""),EmbeddedSftpServer.fingerprint(host))){
                String part=".localls-upload-replace.part";
                try{tree.writeResumable("/","file.bin",new ByteArrayInputStream(replacement),replacement.length,(n,t)->true,part,"/file.bin","replace",true,(p,h)->{throw new IOException("Before publication");});fail();}catch(IOException expected){}
                assertArrayEquals(old,Files.readAllBytes(root.resolve("file.bin")));
                tree.writeResumable("/","file.bin",new ByteArrayInputStream(replacement),replacement.length,(n,t)->true,part,"/file.bin","replace",true,null);
                assertArrayEquals(replacement,Files.readAllBytes(root.resolve("file.bin")));assertEquals(1,Files.list(root).count());
            }
        }
    }
    @Test public void replacementResumesAfterBackupMoveAndDoesNotLeaveTheOldBackupUntracked()throws Exception{
        Path root=temp.newFolder().toPath();byte[] replacement={1,2,3,4};String part=".localls-upload-crash.part";
        Files.write(root.resolve(part),replacement);Files.write(root.resolve(part+".previous"),new byte[]{9,8,7});
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()){
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            try(SftpClient.TreeSession tree=new SftpClient.TreeSession("127.0.0.1",port,"localls",SshCredentials.key(new String(clientPrivate,"UTF-8"),""),EmbeddedSftpServer.fingerprint(host))){
                tree.writeResumable("/","final.bin",new ByteArrayInputStream(replacement),replacement.length,(n,t)->true,part,"/final.bin","replace",true,null);
                assertArrayEquals(replacement,Files.readAllBytes(root.resolve("final.bin")));try(var files=Files.list(root)){assertEquals("Old backup remained after the replacement was completed",1,files.count());}
            }
        }
    }
    @Test public void serverStartsLockedAndOnlyLocalApprovalEnablesFirstKey() throws Exception {
        Path root=temp.newFolder().toPath();Files.write(root.resolve("test.txt"),new byte[]{1,2,3});
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()) {
            int port=server.startWaiting("127.0.0.1",0,"localls",host,root);
            try(java.net.Socket probe=new java.net.Socket("127.0.0.1",port)) {assertTrue(probe.isConnected());}
            for(boolean hasKey:new boolean[]{true,false}) {
                Session denied=session(port,"localls",hasKey);
                try{denied.connect(4000);fail("Access before local approval");}catch(JSchException expected){}finally{denied.disconnect();}
            }
            server.authorizeFirstClient(EmbeddedSftpServer.authorizedKey(clientPublic));
            Session accepted=session(port,"localls",true);accepted.connect(5000);
            try {ChannelSftp files=(ChannelSftp)accepted.openChannel("sftp");files.connect(4000);
                ByteArrayOutputStream out=new ByteArrayOutputStream();files.get("/test.txt",out);assertArrayEquals(new byte[]{1,2,3},out.toByteArray());files.disconnect();
            }finally{accepted.disconnect();}
            try{server.authorizeFirstClient(host.getPublic());fail("Live replacement accepted");}catch(IllegalStateException expected){}
            server.close();
            int nextPort=server.startWaiting("127.0.0.1",0,"localls",host,root);
            Session deniedAgain=session(nextPort,"localls",true);
            try{deniedAgain.connect(4000);fail("Old authorization survived explicit locked restart");}catch(JSchException expected){}finally{deniedAgain.disconnect();}
        }
    }
    @Test public void atomicFolderUploadsNotifyOnlyFinalNamesAndCancellationDoesNotPublish()throws Exception{
        Path root=temp.newFolder().toPath();java.util.concurrent.BlockingQueue<String> received=new java.util.concurrent.LinkedBlockingQueue<>();
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()){
            server.onReceived(received::add);int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            String pin=EmbeddedSftpServer.fingerprint(host);SshCredentials credential=SshCredentials.key(new String(clientPrivate,"UTF-8"),"");
            try(SftpClient.TreeSession tree=new SftpClient.TreeSession("127.0.0.1",port,"localls",credential,pin)){
                String folder=tree.folder("/","Папка");tree.folder(folder,"пустая");byte[] payload=new byte[2*1024*1024+17];new java.util.Random(71).nextBytes(payload);
                String first=tree.write(folder,"файл.bin",new ByteArrayInputStream(payload),payload.length,(done,total)->true);
                assertEquals("Папка/файл.bin",received.poll(5,java.util.concurrent.TimeUnit.SECONDS));
                ByteArrayOutputStream copy=new ByteArrayOutputStream();tree.read(first,copy,(done,total)->true);assertArrayEquals(payload,copy.toByteArray());assertNull(received.poll(100,java.util.concurrent.TimeUnit.MILLISECONDS));
                tree.write(folder,"файл.bin",new ByteArrayInputStream(new byte[]{9}),1,(done,total)->true);
                assertEquals("Папка/файл (1).bin",received.poll(5,java.util.concurrent.TimeUnit.SECONDS));assertArrayEquals(payload,Files.readAllBytes(root.resolve("Папка/файл.bin")));
                try{tree.write(folder,"cancel.bin",new ByteArrayInputStream(payload),-1,(done,total)->false);fail("Cancelled unknown-length stream was published");}catch(java.io.InterruptedIOException expected){}
                assertFalse(Files.exists(root.resolve("Папка/cancel.bin")));assertNull(received.poll(100,java.util.concurrent.TimeUnit.MILLISECONDS));
                for(RemoteEntry e:tree.list(folder))assertFalse(e.name.startsWith(".localls-upload-"));
            }
        }
    }
    @Test public void uploadsEnforceAnEmptySourceWhileKeepingUnknownSizeAvailable() throws Exception {
        Path root = temp.newFolder().toPath();
        byte[] bytes = {1, 2, 3};
        String part = ".localls-upload-empty.part";
        SshCredentials key = SshCredentials.key(new String(clientPrivate, java.nio.charset.StandardCharsets.UTF_8), "");
        try (EmbeddedSftpServer server = new EmbeddedSftpServer()) {
            int port = server.start("127.0.0.1", 0, "localls", EmbeddedSftpServer.authorizedKey(clientPublic), host, root);
            String pin = EmbeddedSftpServer.fingerprint(host);
            try (SftpClient.TreeSession session = new SftpClient.TreeSession("127.0.0.1", port, "localls", key, pin)) {
                try {
                    session.write("/", "changed.bin", new ByteArrayInputStream(bytes), 0, null);
                    fail("Published data after planning an empty source");
                } catch (com.jcraft.jsch.SftpException expected) {
                    try (var files = Files.list(root)) { assertEquals(0, files.count()); }
                }
                try {
                    session.writeResumable("/", "changed.bin", new ByteArrayInputStream(bytes), 0,
                            null, part, "/changed.bin", "keep", true, null);
                    fail("Published a resumable upload after planning an empty source");
                } catch (IOException expected) {
                    assertEquals(0, Files.size(root.resolve(part)));
                    assertFalse(Files.exists(root.resolve("changed.bin")));
                }
                assertEquals("/empty.bin", session.writeResumable("/", "empty.bin", new ByteArrayInputStream(new byte[0]), 0,
                        null, part, "/empty.bin", "keep", true, null));
                assertEquals(0, Files.size(root.resolve("empty.bin")));
                assertEquals("/unknown.bin", session.write("/", "unknown.bin", new ByteArrayInputStream(bytes), -1, null));
                assertArrayEquals(bytes, Files.readAllBytes(root.resolve("unknown.bin")));
            }
        }
    }
    @Test public void folderSnapshotExcludesInFlightUploadsButKeepsOrdinaryHiddenFiles()throws Exception{
        Path root=temp.newFolder().toPath();
        Files.write(root.resolve(".localls-upload-pending.part"),new byte[]{1});
        Files.write(root.resolve(".notes"),new byte[]{2});
        Files.write(root.resolve("complete.bin"),new byte[]{3});
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()){
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            try(SftpClient.TreeSession tree=new SftpClient.TreeSession("127.0.0.1",port,"localls",SshCredentials.key(new String(clientPrivate,"UTF-8"),""),EmbeddedSftpServer.fingerprint(host))){
                java.util.List<String> names=new java.util.ArrayList<>();for(RemoteEntry entry:tree.list("/"))names.add(entry.name);
                assertTrue(names.contains(".notes"));assertTrue(names.contains("complete.bin"));
                assertFalse("A partial concurrent upload must not be copied as a complete file",names.contains(".localls-upload-pending.part"));
                assertArrayEquals(new byte[]{1},Files.readAllBytes(root.resolve(".localls-upload-pending.part")));
            }
        }
    }
    @Test public void downloadCancellationOnFinalBlockMustNotReportSuccess()throws Exception{
        Path root=temp.newFolder().toPath();Files.write(root.resolve("small.bin"),new byte[]{1,2,3});
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()){
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            try(SftpClient.TreeSession tree=new SftpClient.TreeSession("127.0.0.1",port,"localls",SshCredentials.key(new String(clientPrivate,"UTF-8"),""),EmbeddedSftpServer.fingerprint(host))){
                try{tree.read("/small.bin",new ByteArrayOutputStream(),(done,total)->false);fail("Cancellation on final block was reported as success");}catch(InterruptedIOException expected){}
            }
        }
    }
    @Test public void changedRemoteSourceIsNotReportedAsVerifiedCopy()throws Exception{
        Path root=temp.newFolder().toPath(),source=root.resolve("changing.bin");Files.write(source,new byte[]{1,2,3});
        long originalTime=Files.getLastModifiedTime(source).toMillis();
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()){
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            try(SftpClient.TreeSession tree=new SftpClient.TreeSession("127.0.0.1",port,"localls",SshCredentials.key(new String(clientPrivate,"UTF-8"),""),EmbeddedSftpServer.fingerprint(host))){
                OutputStream target=new ByteArrayOutputStream(){
                    @Override public synchronized void write(byte[] bytes,int offset,int length){super.write(bytes,offset,length);try{Files.setLastModifiedTime(source,java.nio.file.attribute.FileTime.fromMillis(originalTime+10000));}catch(IOException e){throw new java.io.UncheckedIOException(e);}}
                };
                try{tree.read("/changing.bin",target,(done,total)->true);fail("Changed source was reported as a complete stable copy");}catch(IOException expected){}
            }
        }
    }
    @Test public void uploadCancellationCannotBeReversedByMonitorEnd()throws Exception{
        Path root=temp.newFolder().toPath();
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()){
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            try(SftpClient.TreeSession tree=new SftpClient.TreeSession("127.0.0.1",port,"localls",SshCredentials.key(new String(clientPrivate,"UTF-8"),""),EmbeddedSftpServer.fingerprint(host))){
                java.util.concurrent.atomic.AtomicInteger calls=new java.util.concurrent.atomic.AtomicInteger();
                try{tree.write("/","cancel.bin",new ByteArrayInputStream(new byte[]{1,2,3}),3,(done,total)->calls.incrementAndGet()>1);fail("Monitor end reversed cancellation");}catch(InterruptedIOException expected){}
                assertFalse(Files.exists(root.resolve("cancel.bin")));assertEquals(0,tree.list("/").size());
            }
        }
    }
    @Test public void stoppedServerDoesNotPublishPartialUploadAndRetryUsesSameIdentity()throws Exception{
        Path root=temp.newFolder().toPath();byte[] bytes=new byte[2*1024*1024+17];new java.util.Random(93).nextBytes(bytes);
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()){
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            String pin=EmbeddedSftpServer.fingerprint(host);SshCredentials key=SshCredentials.key(new String(clientPrivate,"UTF-8"),"");
            try(SftpClient.TreeSession tree=new SftpClient.TreeSession("127.0.0.1",port,"localls",key,pin)){
                boolean[] stopped={false};
                try{tree.write("/","retry.bin",new ByteArrayInputStream(bytes),bytes.length,(done,total)->{if(!stopped[0]){stopped[0]=true;try{server.close();}catch(IOException e){throw new java.io.UncheckedIOException(e);}}return true;});fail("Disconnected upload reported success");}catch(com.jcraft.jsch.SftpException expected){}
                assertTrue(stopped[0]);assertFalse(Files.exists(root.resolve("retry.bin")));
            }
            int nextPort=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            try(SftpClient.TreeSession retry=new SftpClient.TreeSession("127.0.0.1",nextPort,"localls",key,pin)){
                assertEquals("/retry.bin",retry.write("/","retry.bin",new ByteArrayInputStream(bytes),bytes.length,(done,total)->true));
                assertArrayEquals(bytes,Files.readAllBytes(root.resolve("retry.bin")));
                assertEquals(1,retry.list("/").size());
            }
        }
    }
    @Test public void interruptedDownloadIsNotSuccessAndCanRestartWithSameIdentity()throws Exception {
        Path root=temp.newFolder().toPath();byte[] bytes=new byte[2*1024*1024+17];new java.util.Random(115).nextBytes(bytes);Files.write(root.resolve("download.bin"),bytes);
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()){
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);String pin=EmbeddedSftpServer.fingerprint(host);SshCredentials key=SshCredentials.key(new String(clientPrivate,"UTF-8"),"");
            try(SftpClient.TreeSession tree=new SftpClient.TreeSession("127.0.0.1",port,"localls",key,pin)){
                boolean[] stopped={false};ByteArrayOutputStream partial=new ByteArrayOutputStream();
                try{tree.read("/download.bin",partial,(done,total)->{if(done>0 && !stopped[0]){stopped[0]=true;try{server.close();}catch(IOException e){throw new UncheckedIOException(e);}}return true;});fail("Interrupted download reported success");}catch(com.jcraft.jsch.SftpException | IOException expected){}
                assertTrue(stopped[0]);assertTrue(partial.size()<bytes.length);assertArrayEquals(bytes,Files.readAllBytes(root.resolve("download.bin")));
            }
            int next=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);try(SftpClient.TreeSession retry=new SftpClient.TreeSession("127.0.0.1",next,"localls",key,pin)){
                ByteArrayOutputStream result=new ByteArrayOutputStream();retry.read("/download.bin",result,(done,total)->true);assertArrayEquals(bytes,result.toByteArray());
            }
        }
    }
    @Test public void failingUploadSourceRemovesPartialAndRetryPublishesOnlyCompleteFile()throws Exception {
        Path root=temp.newFolder().toPath();byte[] bytes=new byte[512*1024];new java.util.Random(117).nextBytes(bytes);java.util.concurrent.BlockingQueue<String> received=new java.util.concurrent.LinkedBlockingQueue<>();
        java.util.concurrent.CountDownLatch writeReplyHeld=new java.util.concurrent.CountDownLatch(1),releaseWriteReply=new java.util.concurrent.CountDownLatch(1),sourceFailed=new java.util.concurrent.CountDownLatch(1);
        java.util.concurrent.ExecutorService sender=java.util.concurrent.Executors.newSingleThreadExecutor();
        java.util.List<Integer> requests=new java.util.concurrent.CopyOnWriteArrayList<>();
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()){
            server.onReceived(received::add);int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            java.lang.reflect.Field field=EmbeddedSftpServer.class.getDeclaredField("server");field.setAccessible(true);
            org.apache.sshd.server.SshServer ssh=(org.apache.sshd.server.SshServer)field.get(server);
            org.apache.sshd.sftp.server.SftpSubsystemFactory factory=(org.apache.sshd.sftp.server.SftpSubsystemFactory)ssh.getSubsystemFactories().get(0);
            factory.addSftpEventListener(new org.apache.sshd.sftp.server.SftpEventListener(){
                private final java.util.concurrent.atomic.AtomicBoolean held=new java.util.concurrent.atomic.AtomicBoolean();
                @Override public void received(org.apache.sshd.server.session.ServerSession session,int type,int id){requests.add(type);}
                @Override public void written(org.apache.sshd.server.session.ServerSession session,String handle,org.apache.sshd.sftp.server.FileHandle file,long offset,byte[] data,int start,int length,Throwable error)throws IOException{
                    if(held.compareAndSet(false,true)){
                        writeReplyHeld.countDown();
                        try{if(!releaseWriteReply.await(8,java.util.concurrent.TimeUnit.SECONDS))throw new IOException("Controlled write reply was not released");}
                        catch(InterruptedException interrupted){Thread.currentThread().interrupt();throw new IOException(interrupted);}
                    }
                }
            });
            String pin=EmbeddedSftpServer.fingerprint(host);SshCredentials key=SshCredentials.key(new String(clientPrivate,"UTF-8"),"");
            IOException sourceError=new IOException("Source disappeared");
            java.util.concurrent.Future<Exception> failed=sender.submit(()->{
                try(SftpClient.TreeSession tree=new SftpClient.TreeSession("127.0.0.1",port,"localls",key,pin)){
                    InputStream broken=new FilterInputStream(new ByteArrayInputStream(bytes)){int consumed;@Override public int read(byte[] b,int offset,int length)throws IOException{if(consumed>=65536){sourceFailed.countDown();throw sourceError;}int n=super.read(b,offset,Math.min(length,65536-consumed));if(n>0)consumed+=n;return n;}};
                    try{tree.write("/","source.bin",broken,bytes.length,(done,total)->true);return null;}catch(com.jcraft.jsch.SftpException | IOException expected){return expected;}
                }
            });
            try{
                assertTrue("Upload never reached the controlled write",writeReplyHeld.await(5,java.util.concurrent.TimeUnit.SECONDS));
                assertTrue("Source must fail while the write reply is still pending",sourceFailed.await(5,java.util.concurrent.TimeUnit.SECONDS));
                assertFalse("Upload finished before its pending write was acknowledged",failed.isDone());
            }finally{releaseWriteReply.countDown();}
            Exception failure=failed.get(10,java.util.concurrent.TimeUnit.SECONDS);
            assertNotNull("Broken source was published",failure);
            boolean retained=false;for(Throwable cause=failure;cause!=null;cause=cause.getCause())if(cause==sourceError)retained=true;
            assertTrue("Original source error was lost",retained);
            int close=requests.indexOf(org.apache.sshd.sftp.common.SftpConstants.SSH_FXP_CLOSE),remove=requests.indexOf(org.apache.sshd.sftp.common.SftpConstants.SSH_FXP_REMOVE);
            assertTrue("Failed upload handle was not closed",close>=0);
            assertTrue("Temporary file was removed before closing its handle",remove>close);
            // The service closes a failed session. Retry opens a new one with the same pinned identity.
            try(SftpClient.TreeSession retry=new SftpClient.TreeSession("127.0.0.1",port,"localls",key,pin)){
                assertEquals(0,retry.list("/").size());try(var files=Files.list(root)){assertEquals("Partial source left a temporary file",0,files.count());}assertNull(received.poll(100,java.util.concurrent.TimeUnit.MILLISECONDS));
                retry.write("/","source.bin",new ByteArrayInputStream(bytes),bytes.length,(done,total)->true);assertEquals("source.bin",received.poll(5,java.util.concurrent.TimeUnit.SECONDS));assertArrayEquals(bytes,Files.readAllBytes(root.resolve("source.bin")));
            }
        }finally{releaseWriteReply.countDown();sender.shutdownNow();assertTrue("Upload worker did not stop",sender.awaitTermination(10,java.util.concurrent.TimeUnit.SECONDS));}
    }
    @Test public void transferRenameAndDeleteWithinShare() throws Exception {
        Path root=temp.newFolder().toPath();
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()) {
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            Session s=session(port,"localls",true);s.connect(5000);
            try { ChannelSftp ftp=(ChannelSftp)s.openChannel("sftp");ftp.connect(4000);
                byte[] payload=new byte[1024*1024+17];new java.util.Random(42).nextBytes(payload);
                ftp.mkdir("/folder");ftp.put(new ByteArrayInputStream(payload),"/folder/input.bin");
                ByteArrayOutputStream out=new ByteArrayOutputStream();ftp.get("/folder/input.bin",out);assertArrayEquals(payload,out.toByteArray());
                ftp.rename("/folder/input.bin","/folder/renamed.bin");assertEquals(payload.length,ftp.stat("/folder/renamed.bin").getSize());
                ftp.rm("/folder/renamed.bin");ftp.rmdir("/folder");ftp.disconnect();
            } finally {s.disconnect();}
        }
    }
    @Test public void changedServerAtNewAddressIsRejectedBeforeClientAuthentication()throws Exception{
        KeyPairGenerator generator=KeyPairGenerator.getInstance("RSA");generator.initialize(3072);KeyPair changedHost=generator.generateKeyPair();
        java.util.concurrent.atomic.AtomicInteger authenticationAttempts=new java.util.concurrent.atomic.AtomicInteger();
        org.apache.sshd.server.SshServer replacement=org.apache.sshd.server.SshServer.setUpDefaultServer();
        replacement.setHost("127.0.0.1");replacement.setPort(0);
        replacement.setKeyPairProvider(session->java.util.Collections.singletonList(changedHost));
        replacement.setUserAuthFactories(java.util.Collections.singletonList(org.apache.sshd.server.auth.pubkey.UserAuthPublicKeyFactory.INSTANCE));
        replacement.setPublickeyAuthenticator((user,key,session)->{authenticationAttempts.incrementAndGet();return true;});
        try{
            replacement.start();
            SshCredentials key=SshCredentials.key(new String(clientPrivate,"UTF-8"),"");
            try(SftpClient.TreeSession ignored=new SftpClient.TreeSession("127.0.0.1",replacement.getPort(),"localls",key,EmbeddedSftpServer.fingerprint(host))){fail("Changed server key accepted");}
            catch(JSchException expected){assertTrue(expected.getMessage(),expected.getMessage().contains("HostKey"));}
            assertEquals("Client public key must not be offered before checking the server identity",0,authenticationAttempts.get());
        }finally{replacement.close();}
    }
    @Test public void passwordAndWrongUsernameAndUnknownKeyCannotAuthenticate() throws Exception {
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()) {
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,temp.newFolder().toPath());
            for(Session s:new Session[]{session(port,"localls",false),session(port,"other",true)}) {
                try{s.connect(4000);fail("Unauthorized authentication");}catch(JSchException expected){}finally{s.disconnect();}
            }
            JSch other=new JSch();com.jcraft.jsch.KeyPair pair=com.jcraft.jsch.KeyPair.genKeyPair(other,com.jcraft.jsch.KeyPair.RSA,3072);
            ByteArrayOutputStream out=new ByteArrayOutputStream();pair.writePrivateKey(out);other.addIdentity("wrong",out.toByteArray(),null,null);pair.dispose();
            Session wrong=other.getSession("localls","127.0.0.1",port);wrong.setConfig("StrictHostKeyChecking","no");
            try{wrong.connect(4000);fail("Unknown key accepted");}catch(JSchException expected){}finally{wrong.disconnect();}
        }
    }
    @Test public void traversalLinksCommandsAndForwardingAreDenied() throws Exception {
        Path parent=temp.newFolder().toPath(),root=Files.createDirectory(parent.resolve("share"));Files.write(parent.resolve("secret"),"private".getBytes());
        Files.createSymbolicLink(root.resolve("escape"),parent);
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()) {
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            Session s=session(port,"localls",true);s.connect(5000);
            try {ChannelSftp ftp=(ChannelSftp)s.openChannel("sftp");ftp.connect(4000);
                for(String path:new String[]{"/../secret","/../../secret","/escape/secret"}) {
                    try {ftp.get(path,new ByteArrayOutputStream());fail("Read outside share: "+path);}catch(SftpException expected){}
                }
                try {ftp.symlink("/escape","/new-link");fail("Created symlink");}catch(SftpException expected){}
                for(String type:new String[]{"shell","exec"}) {
                    Channel c=s.openChannel(type);if(c instanceof ChannelExec)((ChannelExec)c).setCommand("id");
                    try{c.connect(2000);fail("Command channel accepted");}catch(JSchException expected){}finally{c.disconnect();}
                }
                try {s.setPortForwardingR(0,"127.0.0.1",22);fail("Remote forward accepted");}catch(JSchException expected){}
                ftp.disconnect();
            }finally{s.disconnect();}
        }
    }
    @Test public void hostFingerprintPersistsAcrossRestartsAndStopClosesPort() throws Exception {
        String fingerprint=EmbeddedSftpServer.fingerprint(host);assertTrue(fingerprint.startsWith("SHA256:"));
        EmbeddedSftpServer server=new EmbeddedSftpServer();int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,temp.newFolder().toPath());
        Session s=session(port,"localls",true);s.connect(5000);String first=s.getHostKey().getKey();s.disconnect();server.close();server.close();
        try {new java.net.Socket("127.0.0.1",port).close();fail("Port still open");}catch(IOException expected){}
        try(EmbeddedSftpServer next=new EmbeddedSftpServer()) {int nextPort=next.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,temp.newFolder().toPath());
            s=session(nextPort,"localls",true);s.connect(5000);assertEquals(first,s.getHostKey().getKey());s.disconnect();}
    }
    @Test public void localLsProbeRecognizesSftpWithoutShell() throws Exception {
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()) {
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,temp.newFolder().toPath());
            String pin=SshClient.probeFingerprint("127.0.0.1",port,"localls");
            assertEquals(EmbeddedSftpServer.fingerprint(host),pin);
            ServerStats stats=SshClient.probe("127.0.0.1",port,"localls",SshCredentials.key(new String(clientPrivate,"UTF-8"),""),pin);
            assertTrue(stats.authenticated);assertTrue(stats.hostKeyTrusted);assertTrue(stats.sftpOnly);assertEquals("",stats.error);
        }
    }
    @Test public void simultaneousClientsTransferDifferentFiles() throws Exception {
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()) {
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,temp.newFolder().toPath());
            java.util.concurrent.ExecutorService workers=java.util.concurrent.Executors.newFixedThreadPool(2);
            try {
                java.util.List<java.util.concurrent.Future<?>> tasks=new java.util.ArrayList<>();
                for(int i=0;i<2;i++) {final int index=i;tasks.add(workers.submit(() -> {
                    Session connection=null;
                    try {connection=session(port,"localls",true);connection.connect(5000);ChannelSftp files=(ChannelSftp)connection.openChannel("sftp");files.connect(4000);
                        byte[] bytes=new byte[8*1024*1024+index];new java.util.Random(index+10).nextBytes(bytes);
                        files.put(new ByteArrayInputStream(bytes),"/parallel-"+index);ByteArrayOutputStream result=new ByteArrayOutputStream();files.get("/parallel-"+index,result);
                        assertArrayEquals(bytes,result.toByteArray());files.disconnect();
                    } catch(Exception e) {throw new RuntimeException(e);} finally {if(connection!=null)connection.disconnect();}
                }));}
                for(java.util.concurrent.Future<?> task:tasks)task.get(30,java.util.concurrent.TimeUnit.SECONDS);
            } finally {workers.shutdownNow();}
        }
    }
    @Test public void resumesUploadAndSupportsEmptyAndUnicodeFiles() throws Exception {
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()) {
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,temp.newFolder().toPath());
            Session connection=session(port,"localls",true);connection.connect(5000);
            try {ChannelSftp files=(ChannelSftp)connection.openChannel("sftp");files.connect(4000);
                byte[] bytes=new byte[2*1024*1024+7];new java.util.Random(77).nextBytes(bytes);
                String name="/Файл с пробелом.bin";
                files.put(new ByteArrayInputStream(Arrays.copyOf(bytes,bytes.length/2)),name);
                files.put(new ByteArrayInputStream(bytes),name,ChannelSftp.RESUME);
                ByteArrayOutputStream result=new ByteArrayOutputStream();files.get(name,result);assertArrayEquals(bytes,result.toByteArray());
                files.put(new ByteArrayInputStream(new byte[0]),"/пустой.txt");assertEquals(0,files.stat("/пустой.txt").getSize());
                files.disconnect();
            } finally {connection.disconnect();}
        }
    }
    @Test public void connectionLimitRejectsFifthSessionAndStoppingDisconnectsClients() throws Exception {
        EmbeddedSftpServer server=new EmbeddedSftpServer();java.util.List<Session> connections=new java.util.ArrayList<>();
        try {int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,temp.newFolder().toPath());
            for(int i=0;i<4;i++){Session connection=session(port,"localls",true);connections.add(connection);connection.connect(5000);}
            Session excess=session(port,"localls",true);
            try{excess.connect(4000);fail("Fifth authenticated session accepted");}catch(JSchException expected){}finally{excess.disconnect();}
            ChannelSftp files=(ChannelSftp)connections.get(0).openChannel("sftp");files.connect(4000);server.close();
            try{files.ls("/");fail("Client still works after stop");}catch(SftpException expected){}
        } finally {server.close();for(Session connection:connections)connection.disconnect();}
    }
    @Test public void busyPortDoesNotPreventRetryAndDirectForwardAndHardlinkAreDenied() throws Exception {
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()) {
            Path root=temp.newFolder().toPath();
            try(java.net.ServerSocket occupied=new java.net.ServerSocket(0)) {
                try{server.start("127.0.0.1",occupied.getLocalPort(),"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);fail("Started on busy port");}catch(IOException expected){}
            }
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            Session connection=session(port,"localls",true);connection.connect(5000);
            try{ChannelSftp files=(ChannelSftp)connection.openChannel("sftp");files.connect(4000);files.put(new ByteArrayInputStream(new byte[]{42}),"/original");
                try{files.hardlink("/original","/alias");fail("Hardlink accepted");}catch(SftpException expected){}
                ChannelDirectTCPIP direct=(ChannelDirectTCPIP)connection.openChannel("direct-tcpip");direct.setHost("127.0.0.1");direct.setPort(port);
                try{direct.connect(2000);fail("Direct forward accepted");}catch(JSchException expected){}finally{direct.disconnect();}
                files.disconnect();
            }finally{connection.disconnect();}
        }
    }
    @Test public void independentOpenSshClientCanTransferWithStrictHostChecking() throws Exception {
        Path work=temp.newFolder().toPath(),root=Files.createDirectory(work.resolve("share"));
        Path identity=work.resolve("id_rsa");Files.write(identity,clientPrivate);
        Files.setPosixFilePermissions(identity,java.util.EnumSet.of(java.nio.file.attribute.PosixFilePermission.OWNER_READ,java.nio.file.attribute.PosixFilePermission.OWNER_WRITE));
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()) {
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            Session captured=session(port,"localls",true);captured.connect(5000);
            String hostEntry="[127.0.0.1]:"+port+" "+captured.getHostKey().getType()+" "+captured.getHostKey().getKey()+"\n";captured.disconnect();
            Path known=work.resolve("known_hosts");Files.write(known,hostEntry.getBytes(java.nio.charset.StandardCharsets.UTF_8));
            byte[] bytes=new byte[3*1024*1024+31];new java.util.Random(991).nextBytes(bytes);
            Path input=work.resolve("input.bin"),output=work.resolve("output.bin"),batch=work.resolve("batch.txt"),log=work.resolve("openssh.log");Files.write(input,bytes);
            String commands="put "+input+" /independent.bin\nget /independent.bin "+output+"\nrm /independent.bin\n";
            Files.write(batch,commands.getBytes(java.nio.charset.StandardCharsets.UTF_8));
            Process process=new ProcessBuilder("sftp","-b",batch.toString(),"-P",String.valueOf(port),"-i",identity.toString(),
                    "-o","BatchMode=yes","-o","StrictHostKeyChecking=yes","-o","UserKnownHostsFile="+known,
                    "-o","IdentitiesOnly=yes","-o","IdentityAgent=none","localls@127.0.0.1").redirectErrorStream(true).redirectOutput(log.toFile()).start();
            if(!process.waitFor(20,java.util.concurrent.TimeUnit.SECONDS)){process.destroyForcibly();fail("OpenSSH client timeout");}
            assertEquals(new String(Files.readAllBytes(log),java.nio.charset.StandardCharsets.UTF_8),0,process.exitValue());
            assertArrayEquals(bytes,Files.readAllBytes(output));assertFalse(Files.exists(root.resolve("independent.bin")));
        }
    }
    @Test public void independentClientOnDifferentSourceIpTransfersBothWays()throws Exception{
        Path work=temp.newFolder().toPath(),root=Files.createDirectory(work.resolve("server"));
        Path identity=work.resolve("id_rsa"),known=work.resolve("known_hosts"),input=work.resolve("input.bin"),output=work.resolve("output.bin"),batch=work.resolve("batch.txt"),log=work.resolve("sftp.log");
        Files.write(identity,clientPrivate);Files.setPosixFilePermissions(identity,java.util.EnumSet.of(java.nio.file.attribute.PosixFilePermission.OWNER_READ,java.nio.file.attribute.PosixFilePermission.OWNER_WRITE));
        byte[] bytes=new byte[5*1024*1024+31];new java.util.Random(2026).nextBytes(bytes);Files.write(input,bytes);
        String serverIp="127.0.0.2",clientIp="127.0.0.5";assertNotEquals(serverIp,clientIp);
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()){
            int port=server.start(serverIp,0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            JSch jsch=new JSch();jsch.addIdentity("test",clientPrivate,null,null);jsch.setHostKeyRepository(new PinnedHostKeyRepository(jsch,EmbeddedSftpServer.fingerprint(host)));
            Session captured=jsch.getSession("localls",serverIp,port);captured.setConfig("StrictHostKeyChecking","yes");captured.setConfig("PreferredAuthentications","publickey");
            try{captured.connect(5000);Files.write(known,("["+serverIp+"]:"+port+" "+captured.getHostKey().getType()+" "+captured.getHostKey().getKey()+"\n").getBytes(java.nio.charset.StandardCharsets.UTF_8));}finally{captured.disconnect();}
            Files.write(batch,("put "+input+" /network.bin\nget /network.bin "+output+"\n").getBytes(java.nio.charset.StandardCharsets.UTF_8));
            Process process=new ProcessBuilder("sftp","-b",batch.toString(),"-P",String.valueOf(port),"-i",identity.toString(),
                    "-o","BindAddress="+clientIp,"-o","BatchMode=yes","-o","StrictHostKeyChecking=yes","-o","UserKnownHostsFile="+known,
                    "-o","IdentitiesOnly=yes","-o","IdentityAgent=none","localls@"+serverIp).redirectErrorStream(true).redirectOutput(log.toFile()).start();
            if(!process.waitFor(25,java.util.concurrent.TimeUnit.SECONDS)){process.destroyForcibly();fail("Independent client timed out");}
            assertEquals(new String(Files.readAllBytes(log),java.nio.charset.StandardCharsets.UTF_8),0,process.exitValue());
            assertArrayEquals(bytes,Files.readAllBytes(output));assertArrayEquals(bytes,Files.readAllBytes(root.resolve("network.bin")));
        }
    }
    @Test public void ecdsaPublicKeyParsesAndAuthenticates() throws Exception {
        JSch client=new JSch();
        com.jcraft.jsch.KeyPair pair=com.jcraft.jsch.KeyPair.genKeyPair(client,com.jcraft.jsch.KeyPair.ECDSA,256);
        ByteArrayOutputStream priv=new ByteArrayOutputStream(),pub=new ByteArrayOutputStream();
        pair.writePrivateKey(priv);pair.writePublicKey(pub,"test");pair.dispose();
        String text=pub.toString("UTF-8");
        client.addIdentity("ec",priv.toByteArray(),null,null);
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()) {
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(text),host,temp.newFolder().toPath());
            Session session=client.getSession("localls","127.0.0.1",port);
            session.setConfig("StrictHostKeyChecking","no");session.setConfig("PreferredAuthentications","publickey");
            try {session.connect(5000);assertTrue(session.isConnected());} finally {session.disconnect();}
        }
    }
    @Test public void wrappedPublicKeyIsNormalizedWithoutChangingIdentity() throws Exception {
        String[] fields=clientPublic.trim().split("\\s+");
        String wrapped=fields[0]+"\n"+fields[1].replaceAll("(.{64})","$1\n")+"\nLocalLS";
        assertArrayEquals(EmbeddedSftpServer.authorizedKey(clientPublic).getEncoded(),EmbeddedSftpServer.authorizedKey(wrapped).getEncoded());
        assertFalse(EmbeddedSftpServer.normalizeAuthorizedKey(wrapped).contains("\n"));
    }
    @Test public void privateAndMalformedAndWeakPublicKeysAreRejected() throws Exception {
        for(String value:new String[]{new String(clientPrivate,"UTF-8"),"ssh-rsa invalid","ssh-ed25519 AAAA","",clientPublic+clientPublic}) {
            try{EmbeddedSftpServer.authorizedKey(value);fail("Invalid public key accepted");}catch(Exception expected){}
        }
        com.jcraft.jsch.KeyPair weak=com.jcraft.jsch.KeyPair.genKeyPair(new JSch(),com.jcraft.jsch.KeyPair.RSA,2048);ByteArrayOutputStream out=new ByteArrayOutputStream();weak.writePublicKey(out,"weak");weak.dispose();
        try{EmbeddedSftpServer.authorizedKey(out.toString("UTF-8"));fail("Weak RSA accepted");}catch(Exception expected){}
    }
    @Test public void deletingLiteralWildcardFileNeverDeletesItsNeighbours()throws Exception{
        Path root=temp.newFolder().toPath();Files.write(root.resolve("*.txt"),new byte[]{1});Files.write(root.resolve("keep.txt"),new byte[]{7,8});
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()){
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            SftpClient.delete("127.0.0.1",port,"localls",SshCredentials.key(new String(clientPrivate,"UTF-8"),""),EmbeddedSftpServer.fingerprint(host),new RemoteEntry("*.txt","/*.txt",false,1,0));
            assertFalse(Files.exists(root.resolve("*.txt")));assertArrayEquals("Literal delete expanded into other files",new byte[]{7,8},Files.readAllBytes(root.resolve("keep.txt")));
        }
    }
    @Test public void deletingLiteralWildcardDirectoryNeverDeletesOtherDirectories()throws Exception{
        Path root=temp.newFolder().toPath();Files.createDirectory(root.resolve("?.dir"));Files.createDirectory(root.resolve("a.dir"));
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()){
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            SftpClient.delete("127.0.0.1",port,"localls",SshCredentials.key(new String(clientPrivate,"UTF-8"),""),EmbeddedSftpServer.fingerprint(host),new RemoteEntry("?.dir","/?.dir",true,0,0));
            assertFalse(Files.exists(root.resolve("?.dir")));assertTrue("Literal directory delete expanded into neighbours",Files.isDirectory(root.resolve("a.dir")));
        }
    }
    @Test public void globCharactersRemainLiteralAcrossBrowseCopyAndRename()throws Exception{
        Path root=temp.newFolder().toPath();Files.createDirectory(root.resolve("group*"));Files.createDirectory(root.resolve("group1"));
        Files.write(root.resolve("group*/dataA.bin"),new byte[]{9});
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()){
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            String pin=EmbeddedSftpServer.fingerprint(host);SshCredentials key=SshCredentials.key(new String(clientPrivate,"UTF-8"),"");
            assertEquals("/group*",SftpClient.browse("127.0.0.1",port,"localls",key,pin,"/group*").path);
            try(SftpClient.TreeSession tree=new SftpClient.TreeSession("127.0.0.1",port,"localls",key,pin)){
                assertEquals("/group*/data?.bin",tree.write("/group*","data?.bin",new ByteArrayInputStream(new byte[]{1,3}),2,(n,total)->true));
                ByteArrayOutputStream copy=new ByteArrayOutputStream();tree.read("/group*/data?.bin",copy,(n,total)->true);assertArrayEquals(new byte[]{1,3},copy.toByteArray());assertEquals(2,tree.list("/group*").size());
            }
            SftpClient.rename("127.0.0.1",port,"localls",key,pin,"/group*/data?.bin","/group*/renamed*.bin");
            assertArrayEquals(new byte[]{1,3},Files.readAllBytes(root.resolve("group*/renamed*.bin")));assertArrayEquals(new byte[]{9},Files.readAllBytes(root.resolve("group*/dataA.bin")));
        }
    }
    @Test public void fileCreatedDuringUploadIsNeverReplacedByFinalRename()throws Exception{
        Path root=temp.newFolder().toPath();byte[] other={9,8,7},mine={1,2,3};
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()){
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            try(SftpClient.TreeSession tree=new SftpClient.TreeSession("127.0.0.1",port,"localls",SshCredentials.key(new String(clientPrivate,"UTF-8"),""),EmbeddedSftpServer.fingerprint(host))){
                boolean[] added={false};String copied=tree.write("/","race.bin",new ByteArrayInputStream(mine),mine.length,(n,total)->{
                    if(!added[0]){added[0]=true;try{Files.write(root.resolve("race.bin"),other);}catch(IOException e){throw new UncheckedIOException(e);}}return true;
                });
                assertArrayEquals("An upload replaced a file created after its initial name check",other,Files.readAllBytes(root.resolve("race.bin")));
                assertNotEquals("/race.bin",copied);assertArrayEquals(mine,Files.readAllBytes(root.resolve(copied.substring(1))));
            }
        }
    }

    @Test public void collisionAtFinalServerRenamePreservesExistingFileAndRetriesAnotherName()throws Exception{
        Path root=temp.newFolder().toPath();byte[] mine={1,4,7},other={9,6,3};
        try(EmbeddedSftpServer server=new EmbeddedSftpServer()){
            int port=server.start("127.0.0.1",0,"localls",EmbeddedSftpServer.authorizedKey(clientPublic),host,root);
            java.lang.reflect.Field field=EmbeddedSftpServer.class.getDeclaredField("server");field.setAccessible(true);
            org.apache.sshd.server.SshServer ssh=(org.apache.sshd.server.SshServer)field.get(server);
            org.apache.sshd.sftp.server.SftpSubsystemFactory subsystem=(org.apache.sshd.sftp.server.SftpSubsystemFactory)ssh.getSubsystemFactories().get(0);
            java.util.concurrent.atomic.AtomicBoolean added=new java.util.concurrent.atomic.AtomicBoolean();
            subsystem.addSftpEventListener(new org.apache.sshd.sftp.server.SftpEventListener(){
                @Override public void moving(org.apache.sshd.server.session.ServerSession session,Path from,Path to,java.util.Collection<CopyOption> options)throws IOException{
                    if(to.toString().equals("/race.bin") && added.compareAndSet(false,true))Files.write(root.resolve("race.bin"),other);
                }
            });
            try(SftpClient.TreeSession tree=new SftpClient.TreeSession("127.0.0.1",port,"localls",SshCredentials.key(new String(clientPrivate,"UTF-8"),""),EmbeddedSftpServer.fingerprint(host))){
                assertEquals("/race (1).bin",tree.write("/","race.bin",new ByteArrayInputStream(mine),mine.length,(n,total)->true));
                assertTrue(added.get());assertArrayEquals(other,Files.readAllBytes(root.resolve("race.bin")));assertArrayEquals(mine,Files.readAllBytes(root.resolve("race (1).bin")));
                assertEquals(2,tree.list("/").size());
            }
        }
    }

}
