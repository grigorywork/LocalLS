package com.bitpoint.homeservercontrol;

import android.app.Application;
import android.content.Intent;
import android.content.pm.ProviderInfo;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.Bundle;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.UUID;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowContentResolver;
import static org.junit.Assert.*;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 30)
public class TransferPublicationTest {
    private static final String AUTHORITY = "transfer.audit.documents";
    private static final byte[] CONTENT = {1, 2, 3, 4};
    private Application app;
    private File share;
    private ReportedSizeDocuments documents;
    private Uri folder;

    public static class ReportedSizeDocuments extends TransferRecoveryTest.Documents {
        @Override public Cursor queryDocument(String id, String[] columns) throws FileNotFoundException {
            if (!(id.endsWith("reported-empty.bin") || id.endsWith("unknown.bin")) || columns == null) {
                return super.queryDocument(id, columns);
            }
            MatrixCursor result = new MatrixCursor(columns);
            try (Cursor entry = super.queryDocument(id, columns)) {
                if (entry.moveToFirst()) {
                    MatrixCursor.RowBuilder row = result.newRow();
                    for (int i = 0; i < columns.length; i++) {
                        if (OpenableColumns.SIZE.equals(columns[i])) {
                            row.add(id.endsWith("reported-empty.bin") ? Long.valueOf(0) : null);
                        } else row.add(entry.getString(i));
                    }
                }
            }
            return result;
        }
    }

    @Before public void setup() throws Exception {
        app = RuntimeEnvironment.getApplication();
        share = EmbeddedServerService.share(app);
        assertTrue(share.isDirectory() || share.mkdirs());
        documents = new ReportedSizeDocuments();
        documents.root = Files.createTempDirectory(app.getCacheDir().toPath(), "audit-").toFile();
        ProviderInfo info = new ProviderInfo();
        info.authority = AUTHORITY;
        info.applicationInfo = app.getApplicationInfo();
        info.exported = true;
        info.grantUriPermissions = true;
        info.readPermission = android.Manifest.permission.MANAGE_DOCUMENTS;
        info.writePermission = android.Manifest.permission.MANAGE_DOCUMENTS;
        documents.attachInfo(app, info);
        ShadowContentResolver.registerProviderInternal(AUTHORITY, documents);
        folder = DocumentFiles.root(DocumentsContract.buildTreeDocumentUri(AUTHORITY, "root"));
    }

    private Intent request(String action, FileNodes.Node source, FileNodes.Node destination) {
        ArrayList<Bundle> sources = new ArrayList<>();
        sources.add(source.bundle());
        return new Intent(app, TransferForegroundService.class).setAction(action)
                .putExtra("request_id", UUID.randomUUID().toString())
                .putParcelableArrayListExtra("sources", sources)
                .putExtra("destination", destination.bundle());
    }

    @Test public void confirmsPublishedCopyAfterSourceWasRemoved() throws Exception {
        String name = "published.bin";
        FileNodes.Node source = new FileNodes.Node("share", name, name, false, CONTENT.length);
        FileNodes.Node destination = new FileNodes.Node("doc", folder.toString(), "Documents", true, 0);
        Intent intent = request("save", source, destination);
        TransferJournal journal = new TransferJournal(app);
        journal.ensure(intent);
        String id = intent.getStringExtra("request_id"), key = TransferJournal.key(source);
        Uri made = DocumentFiles.create(app, folder, name, "application/octet-stream");
        Files.write(new File(documents.root, name).toPath(), CONTENT);
        JSONObject output = new JSONObject().put("parent", TransferJournal.node(destination.bundle()))
                .put("name", name).put("madeUri", made.toString());
        journal.item(id, key, new JSONObject().put("targetName", name).put("publishing", true)
                .put("output", output).put("sha256", VerifiedCopy.sha256(new ByteArrayInputStream(CONTENT))));

        new DurableTransferJob(app, journal.request(id), () -> {}, (n, total) -> {}).run();

        assertTrue(journal.item(id, key).getBoolean("done"));
        assertArrayEquals(CONTENT, Files.readAllBytes(new File(documents.root, name).toPath()));
        assertEquals(1, documents.root.list().length);
    }

    @Test public void documentWithKnownZeroSizeCannotPublishExtraBytes() throws Exception {
        String name = "reported-empty.bin";
        Uri uri = DocumentFiles.create(app, folder, name, "application/octet-stream");
        Files.write(new File(documents.root, name).toPath(), CONTENT);
        Intent intent = request("import", FileNodes.document(app, uri), FileNodes.shareRoot());
        new TransferJournal(app).ensure(intent);
        assertThrows(IOException.class, () -> new DurableTransferJob(app, intent, () -> {}, (n, total) -> {}).run());
        assertFalse(new File(share, name).exists());
    }

    @Test public void documentWithUnknownSizeCanStillBeImported() throws Exception {
        String name = "unknown.bin";
        Uri uri = DocumentFiles.create(app, folder, name, "application/octet-stream");
        Files.write(new File(documents.root, name).toPath(), CONTENT);
        Intent intent = request("import", FileNodes.document(app, uri), FileNodes.shareRoot());
        new TransferJournal(app).ensure(intent);
        new DurableTransferJob(app, intent, () -> {}, (n, total) -> {}).run();
        assertArrayEquals(CONTENT, Files.readAllBytes(new File(share, name).toPath()));
    }

    @Test public void oldDocumentJournalCanStillPublishAnEmptyFile() throws Exception {
        String name = "empty-legacy.bin";
        Uri uri = DocumentFiles.create(app, folder, name, "application/octet-stream");
        FileNodes.Node source = FileNodes.document(app, uri);
        Intent intent = request("import", source, FileNodes.shareRoot());
        TransferJournal journal = new TransferJournal(app);
        journal.ensure(intent);
        String id = intent.getStringExtra("request_id"), key = TransferJournal.key(source);
        journal.item(id, key, new JSONObject().put("size", -1).put("stamp", "-1"));

        new DurableTransferJob(app, journal.request(id), () -> {}, (n, total) -> {}).run();

        assertTrue(journal.item(id, key).getBoolean("done"));
        assertEquals(0, Files.size(new File(share, name).toPath()));
    }

    @Test public void shareOutboxHonoursAKnownEmptyInput() throws Exception {
        Uri uri = DocumentFiles.create(app, folder, "reported-empty.bin", "application/octet-stream");
        Files.write(new File(documents.root, "reported-empty.bin").toPath(), CONTENT);
        assertThrows(IOException.class, () -> ShareOutbox.stage(app, java.util.List.of(uri), status -> {}));
        File outbox = new File(app.getFilesDir(), "share-outbox");
        int files = outbox.isDirectory() ? outbox.list().length : 0;
        assertEquals(0, files);
    }

}
