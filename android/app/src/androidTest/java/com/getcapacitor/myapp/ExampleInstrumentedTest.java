package com.getcapacitor.myapp;

import static org.junit.Assert.*;

import android.content.Context;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * Instrumented test, which will execute on an Android device.
 *
 * @see <a href="http://d.android.com/tools/testing">Testing documentation</a>
 */
@RunWith(AndroidJUnit4.class)
public class ExampleInstrumentedTest {

    @Test
    public void useAppContext() throws Exception {
        // Context of the app under test.
        Context appContext = InstrumentationRegistry.getInstrumentation().getTargetContext();

        String testPackage = InstrumentationRegistry.getInstrumentation().getContext().getPackageName();
        assertTrue(testPackage.equals("com.nivra.app.test")
            || testPackage.equals("com.nivra.app.experiencelab.test"));
        assertEquals(testPackage, appContext.getPackageName() + ".test");
    }
}
