import AsyncStorage from '@react-native-async-storage/async-storage';

import { LinearGradient } from 'expo-linear-gradient';

import { router } from 'expo-router';

import { useEffect, useState } from 'react';



import {
  ActivityIndicator,

  Alert,

  Animated,

  Easing,

  Image,

  Platform,

  StatusBar,

  StyleSheet,

  Text,

  TextInput,

  TouchableOpacity,

  View,
} from 'react-native';



import { SafeAreaView } from 'react-native-safe-area-context';
import { DASHBOARD_SESSION_KEY, signInSpecialist } from '../services/awsApi';



// ==========================================

// FONDO AURORA - OPTIMIZADO PARA ANDROID

// ==========================================



const AuroraBackground = () => {

  const [opacity1] = useState(() => new Animated.Value(0.65));

  const [opacity2] = useState(() => new Animated.Value(0.4));



  useEffect(() => {

    const animation1 = Animated.loop(

      Animated.sequence([

        Animated.timing(opacity1, {

          toValue: 1,

          duration: 4500,

          easing: Easing.inOut(Easing.sin),

          useNativeDriver: Platform.OS !== 'web',

        }),

        Animated.timing(opacity1, {

          toValue: 0.35,

          duration: 4500,

          easing: Easing.inOut(Easing.sin),

          useNativeDriver: Platform.OS !== 'web',

        }),

      ])

    );



    const animation2 = Animated.loop(

      Animated.sequence([

        Animated.timing(opacity2, {

          toValue: 0.85,

          duration: 5500,

          easing: Easing.inOut(Easing.sin),

          useNativeDriver: Platform.OS !== 'web',

        }),

        Animated.timing(opacity2, {

          toValue: 0.15,

          duration: 5500,

          easing: Easing.inOut(Easing.sin),

          useNativeDriver: Platform.OS !== 'web',

        }),

      ])

    );



    animation1.start();

    animation2.start();



    return () => {

      animation1.stop();

      animation2.stop();

    };

  }, [opacity1, opacity2]);



  return (

    <View

      pointerEvents="none"

      style={styles.backgroundContainer}

    >

      {/* BASE DEL FONDO */}

      <LinearGradient

        colors={[

          '#11152F',

          '#10172E',

          '#102A40',

        ]}

        locations={[0, 0.55, 1]}

        start={{ x: 0.5, y: 0 }}

        end={{ x: 0.5, y: 1 }}

style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}

      />



      {/* AURORA SUPERIOR MORADA */}

      <Animated.View

        style={[

          styles.topGlow,

          { opacity: opacity1 },

        ]}

      >

        <LinearGradient

          colors={[

            'rgba(30, 144, 255, 0.72)',

            'rgba(30, 144, 255, 0.38)',

            'rgba(30, 144, 255, 0.06)',

            'transparent',

          ]}

          locations={[0, 0.35, 0.7, 1]}

          start={{ x: 0.2, y: 0 }}

          end={{ x: 0.9, y: 1 }}

          style={styles.glowGradient}

        />

      </Animated.View>



      {/* AURORA INFERIOR ROSADA Y AZUL */}

      <Animated.View

        style={[

          styles.bottomGlow,

          { opacity: opacity2 },

        ]}

      >

        <LinearGradient

          colors={[

            'rgba(56, 189, 248, 0.48)',

            'rgba(14, 116, 200, 0.38)',

            'rgba(125, 211, 252, 0.48)',

            'transparent',

          ]}

          locations={[0, 0.35, 0.7, 1]}

          start={{ x: 0, y: 0 }}

          end={{ x: 1, y: 1 }}

          style={styles.glowGradient}

        />

      </Animated.View>



      {/* ILUMINACIÓN AZUL ADICIONAL */}

      <View style={styles.blueGlow}>

        <LinearGradient

          colors={[

            'rgba(56, 189, 248, 0.22)',

            'transparent',

          ]}

          start={{ x: 0, y: 0 }}

          end={{ x: 1, y: 1 }}

          style={styles.glowGradient}

        />

      </View>

    </View>

  );

};



// ==========================================

// PANTALLA DE LOGIN

// ==========================================



export default function LoginScreen() {

  const [email, setEmail] = useState('');

  const [password, setPassword] = useState('');

  const [loading, setLoading] = useState(false);



  const handleLogin = async () => {

    if (!email.trim() || !password.trim()) {

      Alert.alert(

        'Campos incompletos',

        'Por favor ingresa tu correo y contraseña.'

      );

      return;

    }



    if (loading) return;



    setLoading(true);



    try {
      const userSession = await signInSpecialist(email, password);

      await AsyncStorage.setItem(
        DASHBOARD_SESSION_KEY,
        JSON.stringify(userSession)
      );

      router.replace('/');
    } catch (error) {
      console.error('No se pudo iniciar sesión en Cognito:', error);
      Alert.alert(
        'Error de sesión',
        error instanceof Error ? error.message : 'No se pudo autenticar al especialista.',
      );
    } finally {
      setLoading(false);
    }
  };



  // ========================================

  // INTERFAZ

  // ========================================



  return (

    <View style={styles.container}>

   <StatusBar

        barStyle="light-content"

      />

      {/* FONDO AURORA */}

      <AuroraBackground />



      {/* CONTENIDO PRINCIPAL */}

      <SafeAreaView

        style={styles.contentContainer}

        edges={['top', 'bottom']}

      >

        <View style={styles.content}>



          {/* ENCABEZADO */}

          <View style={styles.header}>



            <View style={styles.iconContainer}>

              <Image

                source={require('../../assets/images/logo-neuroflex.webp')}

                style={styles.logoImage}

                resizeMode="contain"

              />

            </View>



            <Text style={styles.title}>

              NeuroFlex VR

            </Text>



            <Text style={styles.subtitle}>

              Acceso seguro para especialistas

            </Text>



          </View>



          {/* FORMULARIO */}

          <View style={styles.form}>



            <Text style={styles.label}>

              Correo Electrónico

            </Text>



            <TextInput

              style={styles.input}

              // 🔥 PLACEHOLDER ACTUALIZADO

              placeholder="especialista@institucion.cl"

              placeholderTextColor="#64748B"

              value={email}

              onChangeText={setEmail}

              keyboardType="email-address"

              autoCapitalize="none"

              autoCorrect={false}

              editable={!loading}

            />



            <Text style={styles.label}>

              Contraseña

            </Text>



            <TextInput

              style={styles.input}

              placeholder="••••••••"

              placeholderTextColor="#64748B"

              value={password}

              onChangeText={setPassword}

              secureTextEntry

              autoCapitalize="none"

              editable={!loading}

              onSubmitEditing={handleLogin}

              returnKeyType="done"

            />



            {/* BOTÓN LOGIN */}

            <TouchableOpacity

              style={[

                styles.button,

                loading && styles.buttonDisabled,

              ]}

              onPress={handleLogin}

              disabled={loading}

              activeOpacity={0.8}

            >

              {loading ? (

                <ActivityIndicator color="#FFFFFF" />

              ) : (

                <Text style={styles.buttonText}>

                  Iniciar Sesión

                </Text>

              )}

            </TouchableOpacity>



          </View>



        </View>

      </SafeAreaView>



    </View>

  );

}



// ==========================================

// ESTILOS

// ==========================================



const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#031A43', position: 'relative', overflow: 'hidden' },
  backgroundContainer: { position: 'absolute', zIndex: 0, elevation: 0, top: 0, left: 0, right: 0, bottom: 0 },
  topGlow: { position: 'absolute', width: 540, height: 540, borderRadius: 270, top: -250, left: -150, overflow: 'hidden' },
  bottomGlow: { position: 'absolute', width: 540, height: 540, borderRadius: 270, bottom: -290, right: -270, overflow: 'hidden' },
  blueGlow: { position: 'absolute', width: 380, height: 380, borderRadius: 190, bottom: -180, left: -170, overflow: 'hidden' },
  glowGradient: { flex: 1, width: '100%', height: '100%' },
  contentContainer: { flex: 1, zIndex: 1, elevation: 1 },
  content: { flex: 1, justifyContent: 'center', paddingHorizontal: 24 },
  header: { alignItems: 'center', marginBottom: 30 },
  iconContainer: { alignItems: 'center', justifyContent: 'center', marginBottom: 8, marginTop: 20 },
  logoImage: { width: 176, height: 176 },
  title: { fontSize: 31, fontWeight: '800', color: '#F4FAFF', letterSpacing: 0.4 },
  subtitle: { fontSize: 13, color: '#C1DDF3', marginTop: 8, fontWeight: '500', textAlign: 'center' },
  form: { paddingHorizontal: 19, paddingVertical: 23, paddingTop: 24, borderRadius: 28, backgroundColor: 'rgba(190, 225, 255, 0.14)', borderWidth: 1, borderColor: 'rgba(225, 243, 255, 0.32)', shadowColor: '#001B42', shadowOffset: { width: 0, height: 12 }, shadowOpacity: 0.22, shadowRadius: 24, elevation: 8 },
  label: { fontSize: 13, color: '#E3F2FF', fontWeight: '700', marginBottom: 9, marginLeft: 4 },
  input: { backgroundColor: 'rgba(3, 28, 66, 0.38)', color: '#FFFFFF', borderRadius: 16, paddingHorizontal: 16, paddingVertical: 15, fontSize: 15, marginBottom: 20, borderWidth: 1, borderColor: 'rgba(220, 242, 255, 0.27)' },
  button: { backgroundColor: '#1689D4', paddingVertical: 17, borderRadius: 17, alignItems: 'center', justifyContent: 'center', marginTop: 10, borderWidth: 1, borderColor: 'rgba(220, 245, 255, 0.45)', shadowColor: '#38BDF8', shadowOffset: { width: 0, height: 6 }, shadowOpacity: 0.38, shadowRadius: 14, elevation: 7 },
  buttonDisabled: { opacity: 0.6 },
  buttonText: { color: '#FFFFFF', fontWeight: '800', fontSize: 16, letterSpacing: 0.2 },
});
